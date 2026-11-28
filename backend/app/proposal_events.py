import logging
from asyncio import Queue, QueueFull
from collections import defaultdict
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID, uuid4

from anyio import CancelScope, create_task_group, fail_after, from_thread, move_on_after
from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketState

from app.sessions import find_session

AUTH_TIMEOUT = 5
SEND_TIMEOUT = 2
MAX_AUTH_LENGTH = 4096
MAX_QUEUED_EVENTS = 16

logger = logging.getLogger(__name__)
router = APIRouter()
EventType = Literal["proposal.countered", "proposal.approved"]


class WsAuth(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["auth"]
    token: str = Field(min_length=1, max_length=256, pattern=r"^[A-Za-z0-9_-]+$")


@dataclass(eq=False)
class Subscription:
    cancel_scope: CancelScope
    messages: Queue[str] = field(default_factory=lambda: Queue(maxsize=MAX_QUEUED_EVENTS))


class ProposalConnections:
    def __init__(self) -> None:
        self._subscriptions: dict[UUID, set[Subscription]] = defaultdict(set)

    def add(self, owner_id: UUID, subscription: Subscription) -> None:
        self._subscriptions[owner_id].add(subscription)

    def remove(self, owner_id: UUID, subscription: Subscription) -> None:
        subscriptions = self._subscriptions.get(owner_id)
        if subscriptions is not None:
            subscriptions.discard(subscription)
            if not subscriptions:
                del self._subscriptions[owner_id]

    def publish(self, owner_id: UUID, message: str) -> None:
        for subscription in tuple(self._subscriptions.get(owner_id, ())):
            try:
                subscription.messages.put_nowait(message)
            except QueueFull:
                self.remove(owner_id, subscription)
                subscription.cancel_scope.cancel()

    def close(self) -> None:
        for subscriptions in self._subscriptions.values():
            for subscription in subscriptions:
                subscription.cancel_scope.cancel()
        self._subscriptions.clear()


class ProposalEvent(BaseModel):
    type: EventType
    eventId: UUID = Field(default_factory=uuid4)
    orderId: UUID
    proposalId: UUID
    versionId: UUID
    occurredAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


def notify_after_commit(
    request: Request, owner_id: UUID, kind: EventType, order_id: UUID, proposal_id: UUID, version_id: UUID,
) -> None:
    try:
        message = ProposalEvent(type=kind, orderId=order_id, proposalId=proposal_id, versionId=version_id)
        from_thread.run_sync(request.app.state.proposal_connections.publish, owner_id, message.model_dump_json())
    except Exception:
        logger.warning("Could not dispatch a committed proposal event")


async def send_events(websocket: WebSocket, subscription: Subscription) -> None:
    try:
        while True:
            message = await subscription.messages.get()
            with fail_after(SEND_TIMEOUT):
                await websocket.send_text(message)
    except Exception:
        subscription.cancel_scope.cancel()


@router.websocket("/ws")
async def proposal_socket(websocket: WebSocket) -> None:
    await websocket.accept()
    try:
        with fail_after(AUTH_TIMEOUT):
            first = await websocket.receive()
    except TimeoutError:
        await websocket.close(1008, "auth_timeout")
        return

    if first["type"] == "websocket.disconnect":
        return
    payload = first.get("text")
    try:
        if payload is None or len(payload) > MAX_AUTH_LENGTH:
            raise ValueError
        credentials = WsAuth.model_validate_json(payload)
    except ValueError:
        await websocket.close(1008, "invalid_auth_message")
        return

    try:
        owner_id = await run_in_threadpool(find_session, websocket.app.state.engine, credentials.token)
    except SQLAlchemyError:
        await websocket.close(1011, "auth_unavailable")
        return
    if owner_id is None:
        await websocket.close(1008, "invalid_token")
        return

    connections = websocket.app.state.proposal_connections
    async with create_task_group() as tasks:
        subscription = Subscription(tasks.cancel_scope)
        connections.add(owner_id, subscription)
        tasks.start_soon(send_events, websocket, subscription)
        try:
            while (await websocket.receive())["type"] != "websocket.disconnect":
                pass
        finally:
            connections.remove(owner_id, subscription)
            tasks.cancel_scope.cancel()

    if websocket.client_state is not WebSocketState.DISCONNECTED:
        with move_on_after(SEND_TIMEOUT), suppress(OSError, RuntimeError, WebSocketDisconnect):
            await websocket.close(1013, "retry_later")
