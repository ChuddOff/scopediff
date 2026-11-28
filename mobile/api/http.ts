import type {
  ApiError, EnhanceDescriptionResult, ID, PdfLink, Proposal,
  ProposalDetail, ProposalResult, PublicProposal, PublicResponse, Service, SessionResponse, TranscribeResult, VersionAction, WsAuth,
} from "../../shared/types";
import { exceedsCharacters, maxAiDescription, maxRequestBytes, requestHeaderReserve, uploadLimit, utf8Bytes,
  validateAiContext, validateAiInput, validateAudio, validateScreenshotResolution } from "./ai-input";
import type { AiInput, ApiClient, LinkedOrder, LinkedOrderDetail, LinkedOrderImportResult, LinkedOrderSummary } from "./client";

export interface HttpApi extends ApiClient {
  health(): Promise<{ status: "ok" }>;
  initializeSession(): Promise<void>;
  listProposals(orderId: ID): Promise<Proposal[]>;
  revokeLink(id: ID, input: VersionAction): Promise<ProposalResult>;
  deleteProposal(id: ID): Promise<void>;
  temporaryPdfUrl(versionId: ID): Promise<string>;
  getVersionPdf(versionId: ID): Promise<FetchResponse>;
  getPublicProposal(token: string): Promise<PublicProposal>;
  respondPublic(token: string, input: PublicResponse): Promise<PublicProposal>;
}

type Dependencies = {
  request?: typeof fetch;
  storage?: Pick<typeof secureStorage, "get" | "set">;
  online?: () => boolean;
  imageDimensions?: Parameters<typeof validateScreenshotResolution>[1];
};

type Request = {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  status: 200 | 201 | 204;
  access?: "public" | "session";
  json?: object;
  form?: FormData;
  accept?: string;
  list?: boolean;
  analysis?: boolean;
  timeout?: number;
};

class HttpError extends Error implements ApiError {
  readonly error: ApiError["error"];

  constructor(readonly status: number, code: string, message: string, readonly outcomeUnknown = false) {
    super(message);
    this.error = { code, message };
  }
}

const statusErrors: Record<number, [string, string]> = {
  400: ["BAD_INPUT", "Проверьте введённые данные."],
  401: ["UNAUTHORIZED", "Сервер не принял сохранённую сессию."],
  404: ["NOT_FOUND", "Запись не найдена или недоступна."],
  409: ["CONFLICT", "Данные изменились. Обновите экран перед повторной попыткой."],
  413: ["FILE_TOO_LARGE", "Сервер отклонил запрос из-за размера. Сократите текст или уменьшите размер вложений."],
  422: ["VALIDATION_ERROR", "Сервер не смог обработать введённые данные."],
  429: ["RATE_LIMITED", "Слишком много запросов. Попробуйте немного позже."],
  502: ["AI_FAILED", "Не удалось обработать запрос с помощью AI. Попробуйте ещё раз."],
  503: ["SERVICE_UNAVAILABLE", "Сервис временно недоступен. Попробуйте позже."],
};

function segment(value: string) {
  if (!value || value === "." || value === "..") throw new HttpError(400, "BAD_INPUT", "Не удалось открыть запись.");
  return encodeURIComponent(value);
}

function requireToken(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(value)) {
    throw new HttpError(0, "INVALID_SESSION", "Не удалось прочитать токен сессии.");
  }
  return value;
}

function reportFailure(response: FetchResponse, mayHaveWritten: boolean, secrets: readonly string[]) {
  const status = response.status;
  const [defaultCode, defaultMessage] = statusErrors[status] ?? ["REQUEST_FAILED", "Сервер не смог обработать запрос."];
  if (status === 401 || status === 413) return new HttpError(status, defaultCode, defaultMessage);

  let body: Partial<ApiError>["error"];
  try { body = response.json<Partial<ApiError>>()?.error; } catch { /* A proxy may send HTML. */ }
  const code = typeof body?.code === "string" && /^[A-Z_]{1,64}$/.test(body.code) ? body.code : defaultCode;
  const unknown = mayHaveWritten && (status === 408 || status === 504 || (status >= 500 && !body));
  const reported = typeof body?.message === "string" ? body.message.trim() : "";
  const message = secrets.reduce((text, secret) => text.split(secret).join("[скрыто]"), reported).slice(0, 360);
  return new HttpError(status, code, unknown ? uncertainMessage : message || defaultMessage, unknown);
}

const uncertainMessage = "Сервер не подтвердил результат. Проверьте данные перед повторной отправкой.";

async function toForm(input: AiInput, extra: Record<string, string> = {}, inspect?: Dependencies["imageDimensions"]) {
  const { text, files } = validateAiInput(input, extra);
  await validateScreenshotResolution(files, inspect);
  const form = new FormData();
  if (text) form.append("text", text);
  for (const file of files) form.append("files", file);
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  return form;
}

export function createHttpApi(configuredBaseUrl: string, dependencies: Dependencies = {}): HttpApi {
  const baseUrl = configuredBaseUrl.trim().replace(/\/+$/, "");
  const sessionKey = `scope.diff.session.v1:${baseUrl}`;
  const request = dependencies.request ?? fetch;
  const storage = dependencies.storage ?? secureStorage;
  const online = dependencies.online ?? (() => device.online);
  let token: string | undefined;
  let tokenNeedsSave = false;
  let initialSessionFailure: unknown;
  let openingSession: Promise<string> | undefined;

  function ensureConfiguration() {
    if (!/^https:\/\/(?:[a-z0-9.-]+|\[[\da-f:]+\])(?::\d+)?\/api\/v1$/i.test(baseUrl)) {
      throw new HttpError(0, "API_NOT_CONFIGURED", "Укажите HTTPS-адрес сервера ScopeDiff с путём /api/v1 в настройках сборки.");
    }
  }

  async function send(path: string, spec: Request, privateToken?: string, publicToken?: string) {
    ensureConfiguration();
    if (online() === false) throw new HttpError(0, "OFFLINE", "Нет подключения к интернету. Проверьте сеть и повторите запрос.");

    const headers: Record<string, string> = { Accept: spec.accept ?? "application/json" };
    if (privateToken) headers.Authorization = `Bearer ${privateToken}`;
    if (spec.json !== undefined) headers["Content-Type"] = "application/json";
    const json = spec.json === undefined ? undefined : JSON.stringify(spec.json);
    if (json !== undefined && utf8Bytes(json) + requestHeaderReserve > maxRequestBytes) {
      throw uploadLimit("Данные превышают лимит запроса в 10 МБ. Сократите текст и попробуйте снова.");
    }
    const body = spec.form ?? json;
    const mayHaveWritten = spec.method !== "GET" && spec.access !== "session" && !spec.analysis;
    let response: FetchResponse | undefined;
    try {
      response = await request(`${baseUrl}${path}`, {
        method: spec.method, headers, body, timeout: spec.timeout ?? (spec.form || spec.analysis ? 90_000 : 20_000),
        cache: spec.method === "GET" ? "no-store" : undefined,
      });
    } catch { /* The SDK reports timeouts and transport errors through the same channel. */ }
    if (!response || response.status <= 0) {
      throw new HttpError(0, "NETWORK_ERROR", mayHaveWritten ? uncertainMessage : "Не удалось связаться с сервером ScopeDiff. Проверьте подключение.", mayHaveWritten);
    }
    if (response.status !== spec.status) {
      if (response.status >= 200 && response.status < 300) throw unexpectedResponse(response.status, mayHaveWritten);
      throw reportFailure(response, mayHaveWritten, [privateToken, publicToken].filter((value): value is string => Boolean(value)));
    }
    return response;
  }

  function unexpectedResponse(status: number, mayHaveWritten: boolean) {
    return new HttpError(status, "INVALID_RESPONSE", mayHaveWritten ? uncertainMessage : "Сервер вернул неожиданный ответ.", mayHaveWritten);
  }

  function decode<T>(response: FetchResponse, spec: Request): T {
    const mayHaveWritten = spec.method !== "GET" && spec.access !== "session" && !spec.analysis;
    let value: T;
    try { value = response.json<T>(); } catch { throw unexpectedResponse(response.status, mayHaveWritten); }
    if (typeof value !== "object" || value === null || Array.isArray(value) !== Boolean(spec.list)) {
      throw unexpectedResponse(response.status, mayHaveWritten);
    }
    return value;
  }

  async function restoreOrCreate(): Promise<string> {
    if (!token) {
      let saved: string | null;
      try { saved = await storage.get(sessionKey); } catch {
        throw new HttpError(0, "SESSION_STORAGE", "Не удалось открыть защищённое хранилище сессии.");
      }
      if (saved !== null) token = requireToken(saved);
      else {
        if (initialSessionFailure) throw initialSessionFailure;
        const spec: Request = { method: "POST", status: 201, access: "session", json: {} };
        try {
          token = requireToken(decode<SessionResponse>(await send("/session", spec), spec).token);
          tokenNeedsSave = true;
        } catch (error) {
          initialSessionFailure = error;
          throw error;
        }
      }
    }
    if (tokenNeedsSave) {
      try { await storage.set(sessionKey, token); } catch {
        throw new HttpError(0, "SESSION_STORAGE", "Не удалось сохранить сессию в защищённом хранилище.");
      }
      tokenNeedsSave = false;
    }
    return token;
  }

  function sessionToken() {
    ensureConfiguration();
    if (token && !tokenNeedsSave) return Promise.resolve(token);
    if (!openingSession) openingSession = restoreOrCreate().finally(() => { openingSession = undefined; });
    return openingSession;
  }

  async function sendJson<T>(path: string, spec: Request, publicToken?: string): Promise<T> {
    const privateToken = spec.access === "public" ? undefined : await sessionToken();
    return decode<T>(await send(path, spec, privateToken, publicToken), spec);
  }

  const get = <T>(path: string, list = false) => sendJson<T>(path, { method: "GET", status: 200, list });
  const create = <T>(path: string, json: object) => sendJson<T>(path, { method: "POST", status: 201, json });
  const update = <T>(path: string, json: object) => sendJson<T>(path, { method: "PATCH", status: 200, json });
  const action = <T>(path: string, json: object) => sendJson<T>(path, { method: "POST", status: 200, json });
  async function remove(path: string) { await send(path, { method: "DELETE", status: 204 }, await sessionToken()); }
  const proposal = (id: ID) => `/proposals/${segment(id)}`;
  const order = (id: ID) => `/orders/${segment(id)}`;
  const service = (id: ID) => `/services/${segment(id)}`;

  return {
    demo: false,
    allowInitialSessionRetry() { initialSessionFailure = undefined; },
    async initializeSession() { await sessionToken(); },
    async openProposalSocket() {
      if (!online()) throw new HttpError(0, "OFFLINE", "Нет подключения к интернету.");
      const token = await sessionToken();
      const socket = new WebSocket(baseUrl.replace(/^https:/i, "wss:") + "/ws");
      return { socket, authenticate: () => socket.send(JSON.stringify({ type: "auth", token } satisfies WsAuth)) };
    },
    health: () => sendJson("/health", { method: "GET", status: 200, access: "public" }),
    listServices: () => get<Service[]>("/services", true),
    getService: (id) => get<Service>(service(id)),
    createService: (input) => create<Service>("/services", input),
    updateService: (id, input) => update<Service>(service(id), input),
    deleteService: (id) => remove(service(id)),
    async importServices(input) {
      return sendJson<Service[]>("/services/import", { method: "POST", status: 201,
        form: await toForm(input, {}, dependencies.imageDimensions), list: true });
    },
    async transcribe({ audio, kind, title, context, currentText }) {
      const fields = { kind, title, context, currentText };
      validateAudio(audio, fields);
      const form = new FormData();
      // LeCodes accepts a native File and filename, and has no multipart MIME override.
      form.append("audio", audio, audio.name);
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      try {
        const result = await sendJson<TranscribeResult>("/ai/transcribe", {
          method: "POST", status: 200, form, analysis: true, timeout: 240_000,
        });
        if (typeof result.text !== "string" || !result.text.trim() || exceedsCharacters(result.text, maxAiDescription)) {
          throw unexpectedResponse(200, false);
        }
        return { text: result.text.trim() };
      } catch (error) {
        if (error instanceof HttpError && [404, 405, 501].includes(error.status)) {
          throw new HttpError(error.status, "SERVICE_UNAVAILABLE", "Серверное распознавание пока недоступно. Можно продолжить текстом.");
        }
        if (error instanceof HttpError && error.status === 413) {
          throw new HttpError(413, "FILE_TOO_LARGE", "Сервер отклонил размер аудиофайла. Попробуйте запись покороче или продолжите текстом.");
        }
        throw error;
      }
    },
    async enhanceDescription(input) {
      const path = "/ai/enhance-description";
      validateAiContext(input);
      if (!input.dictation.trim() || input.dictation.includes("\0") || exceedsCharacters(input.dictation.trim(), maxAiDescription)) {
        throw new HttpError(422, "VALIDATION_ERROR", "Введите или запишите текст длиной до 12 000 символов.");
      }
      try {
        const response = await sendJson<EnhanceDescriptionResult>(path, { method: "POST", status: 200, json: input, analysis: true });
        if (typeof response.text !== "string" || !response.text.trim() || exceedsCharacters(response.text, maxAiDescription)) {
          throw unexpectedResponse(200, false);
        }
        return { text: response.text };
      } catch (error) {
        if (error instanceof HttpError && (error.status === 404 || error.status === 501)) {
          throw new HttpError(error.status, "SERVICE_UNAVAILABLE", "Обработка диктовки пока недоступна. Введите текст вручную.");
        }
        throw error;
      }
    },
    listOrders: () => get<LinkedOrderSummary[]>("/orders", true),
    getOrder: (id) => get<LinkedOrderDetail>(order(id)),
    createOrder: (input) => create<LinkedOrder>("/orders", input),
    updateOrder: (id, input) => update<LinkedOrder>(order(id), input),
    deleteOrder: (id) => remove(order(id)),
    async importOrder(input) {
      const extra = input.serviceId === undefined ? undefined : { serviceId: input.serviceId };
      return sendJson<LinkedOrderImportResult>("/orders/import", { method: "POST", status: 201,
        form: await toForm(input, extra, dependencies.imageDimensions) });
    },
    listProposals: (orderId) => get<Proposal[]>(`${order(orderId)}/proposals`, true),
    getProposal: (id) => get<ProposalDetail>(proposal(id)),
    async createProposal(orderId, input) {
      return sendJson<ProposalResult>(`${order(orderId)}/proposals`, { method: "POST", status: 201,
        form: await toForm(input, {}, dependencies.imageDimensions) });
    },
    async reviseProposal(id, input) {
      return sendJson<ProposalResult>(`${proposal(id)}/revise`, {
        method: "POST", status: 200,
        form: await toForm(input, { expectedVersionId: input.expectedVersionId }, dependencies.imageDimensions),
      });
    },
    updateProposal: (id, input) => update<ProposalResult>(proposal(id), input),
    publishProposal: (id, input) => action<ProposalResult>(`${proposal(id)}/publish`, input),
    approveProposal: (id, input) => action<ProposalResult>(`${proposal(id)}/approve`, input),
    rejectProposal: (id, input) => action<ProposalResult>(`${proposal(id)}/reject`, input),
    revokeLink: (id, input) => action<ProposalResult>(`${proposal(id)}/revoke-link`, input),
    deleteProposal: (id) => remove(proposal(id)),
    async temporaryPdfUrl(versionId) {
      const { url } = await action<PdfLink>(`/versions/${segment(versionId)}/pdf-link`, {});
      return url;
    },
    async getVersionPdf(versionId) {
      return send(`/versions/${segment(versionId)}/pdf`, { method: "GET", status: 200, accept: "application/pdf" }, await sessionToken());
    },
    getPublicProposal: (token) => sendJson<PublicProposal>(`/public/${segment(token)}`, { method: "GET", status: 200, access: "public" }, token),
    respondPublic: (token, input) => sendJson<PublicProposal>(`/public/${segment(token)}/respond`, { method: "POST", status: 200, access: "public", json: input }, token),
  };
}
