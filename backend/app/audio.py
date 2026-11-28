from collections.abc import AsyncIterator, Callable
from io import BytesIO
from pathlib import Path
from subprocess import DEVNULL
from tempfile import TemporaryDirectory
from typing import Annotated, Literal
from wave import open as wave_open

from anyio import CancelScope, Path as AsyncPath, fail_after, run_process
from fastapi import Request
from pydantic import BaseModel, StringConstraints, ValidationError
from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect

from app.errors import ApiError, ApiException, VALIDATION_ERROR
from app.orders import INPUT_CONFIG, OrderText

MAX_AUDIO_BYTES = 9_500_000
MAX_BODY_BYTES = 10_000_000
MAX_SECONDS = 120
SAMPLE_RATE = 16_000
SAMPLE_WIDTH = 2
MAX_PCM_BYTES = MAX_SECONDS * SAMPLE_RATE * SAMPLE_WIDTH
DECODE_TIMEOUT_SECONDS = 8
RECEIVE_TIMEOUT_SECONDS = 30
BAD_AUDIO = "Отправьте корректный аудиофайл M4A/AAC, WebM/Opus, WAV/PCM или OGG/Opus"
FieldTitle = Annotated[str, StringConstraints(max_length=160, pattern=r"^[^\x00]*$")]
ContextText = Annotated[str, StringConstraints(max_length=48000, pattern=r"^[^\x00]*$")]

TRANSCRIBE_ERRORS = {
    400: {"model": ApiError, "description": "Некорректная multipart-форма или аудиофайл"},
    413: {"model": ApiError, "description": "Превышен лимит размера или числа файлов"},
    422: VALIDATION_ERROR,
    503: {"model": ApiError, "description": "Распознавание аудио временно недоступно"},
}


class DictationContext(BaseModel):
    model_config = INPUT_CONFIG

    title: FieldTitle
    context: ContextText
    current_text: OrderText


class TranscribeFields(DictationContext):
    kind: Literal[
        "service_import", "order_import", "proposal_create", "proposal_revise",
        "service", "order", "change_item", "conditions", "comment",
    ]
class PublicTranscribeFields(DictationContext):
    kind: Literal["work_title", "change_item", "conditions", "comment"]


class AudioFormParser(MultiPartParser):
    ended = False

    def on_end(self) -> None:
        self.ended = True

    async def parse(self) -> FormData:
        try:
            return await super().parse()
        except BaseException:
            # Starlette only closes partially received files on its own multipart exceptions.
            for file in self._files_to_close_on_error:
                file.close()
            raise


def multipart_body() -> dict:
    schema = TranscribeFields.model_json_schema()
    schema["properties"]["audio"] = {"type": "string", "format": "binary", "maxLength": MAX_AUDIO_BYTES}
    schema["required"].append("audio")
    return {"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": schema}}}}


def size_error() -> ApiException:
    return ApiException(413, "FILE_TOO_LARGE", "Допустим один аудиофайл до 9 500 000 байт и запрос до 10 000 000 байт")


async def limited_stream(request: Request) -> AsyncIterator[bytes]:
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_BODY_BYTES:
            raise size_error()
        yield chunk


async def read_form(request: Request) -> tuple[TranscribeFields, bytes]:
    return await read_audio_form(request, TranscribeFields.model_validate, 4, "Проверьте поля kind, title, context и currentText")


async def read_audio_form[T](
    request: Request, validate: Callable[[dict[str, str]], T], max_fields: int, fields_error: str,
) -> tuple[T, bytes]:
    bad_form = ApiException(400, "BAD_INPUT", "Отправьте аудио и поля в формате multipart/form-data")
    bad_fields = ApiException(422, "VALIDATION_ERROR", fields_error)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "multipart/form-data":
        raise bad_form
    length = request.headers.get("content-length", "")
    if length.isascii() and length.isdecimal() and len(length) < 20 and int(length) > MAX_BODY_BYTES:
        raise size_error()

    parser = AudioFormParser(
        request.headers, limited_stream(request),
        max_files=1, max_fields=max_fields, max_part_size=4 * 48_000,
    )
    try:
        with fail_after(RECEIVE_TIMEOUT_SECONDS):
            form = await parser.parse()
    except MultiPartException as exc:
        if exc.message.startswith("Too many files."):
            raise size_error() from None
        if exc.message.startswith(("Too many fields.", "Part exceeded maximum size")):
            raise bad_fields from None
        raise bad_form from None
    except (MultipartParseError, ClientDisconnect, TimeoutError):
        raise bad_form from None

    try:
        if not parser.ended:
            raise bad_form
        audio = form.get("audio")
        if not isinstance(audio, UploadFile) or not audio.size:
            raise ApiException(400, "BAD_INPUT", BAD_AUDIO)
        if audio.size > MAX_AUDIO_BYTES:
            raise size_error()
        fields = {}
        for name, value in form.multi_items():
            if value is audio:
                continue
            if not isinstance(value, str) or name in fields or name == "audio":
                raise bad_fields
            fields[name] = value
        try:
            payload = validate(fields)
        except ValidationError:
            raise bad_fields from None
        return payload, await audio.read()
    finally:
        with CancelScope(shield=True):
            await form.close()


async def normalized_wav(audio: bytes) -> bytes:
    try:
        with TemporaryDirectory(prefix="scopediff-audio-") as directory:
            source = Path(directory) / "source"
            pcm = Path(directory) / "pcm"
            timing = Path(directory) / "timing"
            await AsyncPath(source).write_bytes(audio)
            with fail_after(DECODE_TIMEOUT_SECONDS):
                decoded = await run_process([
                    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-max_alloc", "33554432",
                    "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm,wav,ogg",
                    "-codec_whitelist", "aac,opus,pcm_u8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le",
                    "-threads", "1", "-filter_complex_threads", "1", "-err_detect", "explode", "-i", str(source),
                    "-filter_complex", "[0:a:0]asettb=1/sr,asetpts=N,asplit[pcm][native];"
                    "[native]asetnsamples=n=4096:p=0[timing]",
                    # Read past 120 seconds to detect overflow before sending anything to ASR.
                    "-map", "[pcm]", "-ac", "1", "-ar", str(SAMPLE_RATE), "-t", str(MAX_SECONDS + 0.01),
                    "-fs", str(MAX_PCM_BYTES + 64 * 1024), "-c:a", "pcm_s16le", "-f", "s16le", str(pcm),
                    # The packet timings count native samples, including overflow rounded away at 16 kHz.
                    "-map", "[timing]", "-ac", "1", "-t", str(MAX_SECONDS + 0.01), "-fs", "262144",
                    "-c:a", "pcm_u8", "-f", "framecrc", str(timing),
                ], stdout=DEVNULL, stderr=DEVNULL, check=False)
            if decoded.returncode:
                raise ApiException(400, "BAD_INPUT", BAD_AUDIO)
            timing_lines = (await AsyncPath(timing).read_text(encoding="ascii")).splitlines()
            pcm_data = await AsyncPath(pcm).read_bytes()
    except TimeoutError:
        raise ApiException(400, "BAD_INPUT", "Не удалось декодировать аудио за отведённое время") from None
    except OSError:
        raise ApiException(503, "SERVICE_UNAVAILABLE", "Распознавание аудио временно недоступно") from None
    time_base = next((line for line in timing_lines if line.startswith("#tb ")), "")
    packet = timing_lines[-1] if timing_lines else ""
    if not pcm_data or not time_base.startswith("#tb 0: 1/") or not packet.startswith("0,"):
        raise ApiException(400, "BAD_INPUT", BAD_AUDIO)
    _, _, start, count, *_ = packet.split(",")
    rate = int(time_base.removeprefix("#tb 0: 1/"))
    if int(start) + int(count) > MAX_SECONDS * rate or len(pcm_data) > MAX_PCM_BYTES:
        raise ApiException(422, "VALIDATION_ERROR", "Длительность записи должна быть не больше 120 секунд")

    wav = BytesIO()
    with wave_open(wav, "wb") as output:
        output.setparams((1, SAMPLE_WIDTH, SAMPLE_RATE, 0, "NONE", "not compressed"))
        output.writeframes(pcm_data)
    return wav.getvalue()
