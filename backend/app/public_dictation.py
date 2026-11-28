import json
from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy.engine import Engine
from starlette.concurrency import run_in_threadpool

from app import ai, audio, orders
from app.ai_routes import until_disconnect
from app.db import Database
from app.errors import ApiError, ApiException, VALIDATION_ERROR
from app.proposals import VersionAction
from app.public_approval import PUBLIC_ERRORS, PublicProposal, read_public
from app.sessions import client_ip

router = APIRouter(prefix="/api/v1/public/{token}/ai", tags=["Public approval"])
PUBLIC_AI_ERRORS = {
    **PUBLIC_ERRORS, **ai.AI_ERRORS, 422: VALIDATION_ERROR,
    400: {"model": ApiError, "description": "Некорректный запрос"},
    403: {"model": ApiError, "description": "Источник запроса не совпадает с адресом страницы"},
    409: {"model": ApiError, "description": "Версия или состояние предложения изменились"},
    413: {"model": ApiError, "description": "Превышен допустимый размер запроса"},
    415: {"model": ApiError, "description": "Неподдерживаемый формат запроса"},
}
MAX_CONTEXT = 48_000
RowKey = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]


class DictationRowField(BaseModel):
    model_config = orders.INPUT_CONFIG

    name: Literal["title", "description"]
    row_key: RowKey


class DictationGeneralField(BaseModel):
    model_config = orders.INPUT_CONFIG

    name: Literal["conditions", "comment"]
    row_key: None


class DictationRow(BaseModel):
    model_config = orders.INPUT_CONFIG

    row_key: RowKey
    id: UUID | None
    title: audio.FieldTitle
    description: orders.OrderText
    price: ai.Rubles | None


class DictationForm(BaseModel):
    model_config = orders.INPUT_CONFIG

    items: Annotated[list[DictationRow], Field(max_length=200)]
    deadline: orders.DateOnly | None
    conditions: orders.OrderText
    comment: orders.OrderText | None


class PublicDictationInput(VersionAction):
    field: Annotated[DictationRowField | DictationGeneralField, Field(discriminator="name")]
    form: DictationForm


class DictationMultipartFields(BaseModel):
    model_config = orders.INPUT_CONFIG

    payload: Annotated[str, Field(max_length=4 * MAX_CONTEXT)]


class PublicEnhanceInput(BaseModel):
    model_config = orders.INPUT_CONFIG

    payload: PublicDictationInput
    dictation: ai.NonBlankText


class PublicFieldText(ai.ScreenshotText):
    text: orders.OrderText


class PublicTitleText(PublicFieldText):
    text: audio.FieldTitle


def require_public_version(token: str, version: UUID, database: Engine) -> PublicProposal:
    document = read_public(token, database)
    if not document.can_respond or document.status != "pending" or document.version_id != version:
        raise ApiException(409, "VERSION_CONFLICT", "Откройте актуальную версию предложения")
    return document


def public_context(document: PublicProposal, payload: PublicDictationInput) -> audio.PublicTranscribeFields:
    published_ids = {item.id for item in document.items}
    row_keys = set()
    selected = None
    items = []
    field = payload.field
    for row in payload.form.items:
        if row.row_key in row_keys or (row.id is not None and row.id not in published_ids):
            raise ApiException(422, "VALIDATION_ERROR", "Проверьте строки опубликованной сметы")
        row_keys.add(row.row_key)
        if row.id is not None:
            published_ids.remove(row.id)
        if row.row_key == field.row_key:
            selected = row
        items.append({"title": row.title, "description": row.description, "price": row.price})

    if isinstance(field, DictationRowField):
        if selected is None:
            raise ApiException(422, "VALIDATION_ERROR", "Выберите поле существующей строки сметы")
        kind = "work_title" if field.name == "title" else "change_item"
        current = selected.title if field.name == "title" else selected.description
    else:
        kind = field.name
        current = getattr(payload.form, field.name) or ""

    # The editor supplies a complete draft, including added and removed rows.
    context = json.dumps({
        "orderTitle": document.order_title, "title": document.title, "items": items,
        "deadline": payload.form.deadline.isoformat() if payload.form.deadline else None,
        "conditions": payload.form.conditions, "comment": payload.form.comment,
    }, ensure_ascii=False, separators=(",", ":"))
    if len(context) > MAX_CONTEXT:
        raise ApiException(422, "VALIDATION_ERROR", "Смета слишком велика для диктовки. Сократите текст для AI или продолжите вручную")
    return audio.PublicTranscribeFields(
        kind=kind, title=selected.title if selected else "", currentText=current, context=context,
    )


def validate_multipart(fields: dict[str, str]) -> PublicDictationInput:
    body = DictationMultipartFields.model_validate(fields)
    return PublicDictationInput.model_validate_json(body.payload)


def link_identity(token: str) -> UUID:
    # A rotated link gets a new budget without storing bearer link tokens in the limiter.
    return UUID(bytes=sha256(token.encode("ascii")).digest()[:16])


@router.post("/transcribe", responses={**PUBLIC_AI_ERRORS, **audio.TRANSCRIBE_ERRORS}, openapi_extra={
    "requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
        "type": "object", "additionalProperties": False, "required": ["payload", "audio"],
        "properties": {
            "payload": {"type": "string", "contentMediaType": "application/json",
                        "contentSchema": {"$ref": "#/components/schemas/PublicDictationInput"}},
            "audio": {"type": "string", "format": "binary", "maxLength": audio.MAX_AUDIO_BYTES},
        },
    }}}},
})
async def transcribe(token: str, request: Request, database: Database) -> ai.EnhancedDescription:
    payload, recording = await audio.read_audio_form(
        request, validate_multipart, 1, "Проверьте JSON в поле payload",
    )

    async def process() -> ai.EnhancedDescription:
        document = await run_in_threadpool(require_public_version, token, payload.expected_version_id, database)
        context = public_context(document, payload)
        result = await request.app.state.changes_analyzer.transcribe(
            link_identity(token), client_ip(request), context, recording, public=True,
        )
        await run_in_threadpool(require_public_version, token, payload.expected_version_id, database)
        return result

    return await until_disconnect(request, process())


@router.post("/enhance-description", responses=PUBLIC_AI_ERRORS)
async def enhance_description(
    token: str, body: PublicEnhanceInput, request: Request, database: Database,
) -> PublicFieldText:
    payload = body.payload

    async def process() -> PublicFieldText:
        document = await run_in_threadpool(require_public_version, token, payload.expected_version_id, database)
        context = public_context(document, payload)
        output = PublicTitleText if context.kind == "work_title" else PublicFieldText
        result = await request.app.state.changes_analyzer.complete(
            link_identity(token), client_ip(request), context.model_dump(by_alias=True) | {"dictation": body.dictation},
            ai.PUBLIC_ENHANCE_PROMPT, output.model_validate_json, public=True,
        )
        await run_in_threadpool(require_public_version, token, payload.expected_version_id, database)
        return result

    return await until_disconnect(request, process())
