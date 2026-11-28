      const dictation = (() => {
        const MAX_RECORDING_MS = 120_000;
        const MAX_AUDIO_BYTES = 9_500_000;
        const recorderTypes = ["audio/webm;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/ogg;codecs=opus"];
        const controls = new Set();
        const canRecord = navigator.mediaDevices?.getUserMedia && typeof MediaRecorder === "function";
        const icon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3"></rect><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-3 0h6"></path></svg>';
        const stopIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>';
        let active = null;
        let retry = null;

        function button(text, className) {
          const element = document.createElement("button");
          element.type = "button";
          if (className) element.className = className;
          element.textContent = text;
          return element;
        }

        function status(control, message) {
          control.status.textContent = message;
        }

        function updateButtons() {
          submit.disabled = locked || Boolean(active);
          for (const control of controls) {
            const selected = active?.control === control;
            const recording = selected && active.phase === "recording";
            control.mic.disabled = locked || (Boolean(active) && !recording);
            control.mic.setAttribute("aria-pressed", String(recording));
            control.mic.setAttribute("aria-label", (recording ? "Остановить запись для поля «" : "Диктовать в поле «") + control.label + "»");
            control.mic.innerHTML = recording ? stopIcon : icon;
            control.cancel.hidden = !selected || recording;
            control.retry.hidden = retry?.control !== control || Boolean(active);
            control.undo.hidden = control.previous === null || selected;
            control.tools.hidden = !control.status.textContent && control.cancel.hidden && control.retry.hidden && control.undo.hidden;
          }
        }

        function release(op) {
          clearTimeout(op.timer);
          op.stream?.getTracks().forEach(track => track.stop());
          op.stream = null;
        }

        function clearRetry() {
          if (retry) status(retry.control, "");
          retry = null;
        }

        function cancelActive(message = "") {
          if (!active) return;
          const op = active;
          active = null;
          op.abort?.abort();
          if (op.recorder?.state === "recording") op.recorder.stop();
          release(op);
          status(op.control, message);
          updateButtons();
        }

        function discard(container) {
          if (active && container.contains(active.control.field)) cancelActive();
          if (retry && container.contains(retry.control.field)) clearRetry();
          for (const control of controls) {
            if (container !== form && container.contains(control.field)) controls.delete(control);
          }
          updateButtons();
        }

        async function requestText(path, options, signal) {
          let response;
          try {
            response = await publicPost("/ai/" + path, { ...options, signal });
          } catch {
            throw { message: "Связь прервалась. Повторите обработку или введите текст вручную.", retryable: true };
          }
          if (response.status === 413) throw { message: "Запись или смета слишком велика. Сократите запись или введите текст вручную." };
          if (response.status === 404) throw { message: "Ссылка недоступна. Попросите исполнителя прислать действующую ссылку." };
          if (response.status === 409) throw { message: "Предложение изменилось. Откройте актуальную смету.", conflict: true };
          const data = await response.json().catch(() => null);
          if (response.ok && typeof data?.text === "string") return data.text;
          throw {
            message: data?.error?.message ?? "Не удалось обработать запись. Можно повторить или ввести текст вручную.",
            retryable: response.status === 429 || response.status >= 500 || response.ok,
          };
        }

        async function process(op) {
          const { control } = op;
          const { field } = control;
          op.phase = "processing";
          op.abort = new AbortController();
          status(control, op.transcript === null ? "Распознаём запись…" : "Обновляем поле…");
          updateButtons();

          try {
            const payload = {
              expectedVersionId: proposal.versionId, field: { name: field.name, rowKey: control.rowKey },
              form: formContent(true),
            };
            if (op.transcript === null) {
              const body = new FormData();
              body.append("payload", JSON.stringify(payload));
              body.append("audio", op.audio, "recording");
              op.transcript = await requestText("transcribe", { body }, op.abort.signal);
              op.audio = null;
            }
            if (active !== op) return;
            status(control, "Обновляем поле…");
            const text = await requestText("enhance-description", {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ payload, dictation: op.transcript }),
            }, op.abort.signal);
            if (active !== op || !field.isConnected || field.value !== op.original) return;
            if (text !== field.value) {
              control.previous = field.value;
              field.value = text;
              status(control, "Поле обновлено.");
            } else {
              status(control, "Текст уже в этом поле.");
            }
          } catch (error) {
            if (active !== op) return;
            status(control, error.message);
            if (error.retryable) retry = op;
            if (error.conflict) {
              refresh.hidden = false;
              refresh.textContent = "Открыть актуальную смету";
            }
          } finally {
            if (active === op) {
              active = null;
              updateButtons();
            }
          }
        }

        function stopRecording(op) {
          if (active !== op || op.phase !== "recording") return;
          op.phase = "stopping";
          clearTimeout(op.timer);
          status(op.control, "Завершаем запись…");
          updateButtons();
          if (op.recorder.state === "recording") op.recorder.stop();
        }

        async function startRecording(control) {
          clearRetry();
          const op = { control, original: control.field.value, phase: "permission", transcript: null };
          active = op;
          status(control, "Разрешите доступ к микрофону…");
          updateButtons();
          try {
            op.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (active !== op) {
              release(op);
              return;
            }
            const mimeType = recorderTypes.find(type => MediaRecorder.isTypeSupported?.(type));
            const recorder = new MediaRecorder(op.stream, mimeType ? { mimeType } : undefined);
            op.recorder = recorder;
            const chunks = [];
            let size = 0;
            recorder.addEventListener("dataavailable", event => {
              if (active !== op || !event.data.size) return;
              size += event.data.size;
              if (size > MAX_AUDIO_BYTES) {
                cancelActive("Запись слишком велика. Сделайте запись короче.");
                return;
              }
              chunks.push(event.data);
            });
            recorder.addEventListener("error", () => {
              if (active === op) cancelActive("Не удалось записать звук. Попробуйте ещё раз или введите текст вручную.");
            });
            recorder.addEventListener("stop", () => {
              release(op);
              if (active !== op) return;
              const actualType = chunks.find(chunk => chunk.type)?.type || recorder.mimeType;
              const recording = new Blob(chunks, { type: actualType });
              if (!recording.size) {
                cancelActive("Запись пуста. Попробуйте ещё раз.");
                return;
              }
              op.audio = recording;
              process(op);
            }, { once: true });
            recorder.start(1000);
            op.phase = "recording";
            op.timer = setTimeout(() => stopRecording(op), MAX_RECORDING_MS);
            status(control, "Идёт запись. Нажмите ещё раз, чтобы закончить.");
            updateButtons();
          } catch (error) {
            if (active !== op) return;
            cancelActive(error.name === "NotAllowedError"
              ? "Доступ к микрофону не разрешён. Разрешите его в браузере или введите текст вручную."
              : "Микрофон недоступен. Попробуйте ещё раз или введите текст вручную.");
          }
        }

        function attach(field, rowKey) {
          if (!canRecord) return;
          const wrapper = field.closest(".dictation-field");
          const tools = document.createElement("div");
          const label = field.closest("label").textContent.trim();
          const control = {
            field, rowKey, label, tools, previous: null,
            mic: button("", "dictation-mic"), cancel: button("Прервать"), retry: button("Повторить обработку"),
            undo: button("Отменить AI-правку"), status: document.createElement("span"),
          };
          control.status.setAttribute("role", "status");
          control.status.className = "dictation-status";
          tools.className = "dictation-tools";
          tools.append(control.status, control.cancel, control.retry, control.undo);
          wrapper.classList.add("with-mic");
          wrapper.append(control.mic);
          wrapper.after(tools);
          controls.add(control);
          control.mic.addEventListener("click", () => {
            if (active?.control === control) stopRecording(active);
            else if (!active && !locked) startRecording(control);
          });
          control.cancel.addEventListener("click", () => cancelActive("Обработка прервана."));
          control.retry.addEventListener("click", () => {
            if (active || locked || retry?.control !== control) return;
            active = retry;
            retry = null;
            process(active);
          });
          control.undo.addEventListener("click", () => {
            if (control.previous === null || active?.control === control) return;
            if (retry?.control === control) clearRetry();
            field.value = control.previous;
            control.previous = null;
            status(control, "AI-правка отменена.");
            updateButtons();
          });
          field.addEventListener("input", () => {
            control.previous = null;
            if (retry?.control === control) clearRetry();
            if (active?.control === control) cancelActive("Ручной ввод сохранён.");
            else status(control, "");
            updateButtons();
          });
          updateButtons();
        }

        window.addEventListener("pagehide", () => discard(form));
        return { attach, discard, busy: () => Boolean(active) };
      })();
