from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import Mock
from zoneinfo import ZoneInfo

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI

from app.gateway.authz import AuthContext
from app.gateway.routers import scheduled_tasks
from deerflow.scheduler.schedules import next_run_at

URL = "/api/scheduled-tasks/preview-cron"
PAYLOAD = {"cron": "0 9 * * 1-5", "timezone": "Asia/Shanghai", "count": 3, "start_at": "2026-09-12T00:00:00Z"}


@pytest_asyncio.fixture
async def client(monkeypatch):
    app = FastAPI()
    app.include_router(scheduled_tasks.router)

    @app.middleware("http")
    async def authenticate(request, call_next):
        user = None if request.headers.get("x-test-auth") == "anonymous" else SimpleNamespace(id="preview-user")
        permissions = [] if request.headers.get("x-test-auth") == "denied" else ["threads:read"]
        request.state.auth = AuthContext(user=user, permissions=permissions)
        return await call_next(request)

    async def user_from_request(request):
        return request.state.auth.user

    monkeypatch.setattr(scheduled_tasks, "get_optional_user_from_request", user_from_request)
    # A preview must remain usable without a task database, thread store or worker.
    for name in ("get_scheduled_task_repo", "get_scheduled_task_run_repo", "get_thread_store", "get_scheduled_task_service", "get_config"):
        monkeypatch.setattr(scheduled_tasks, name, Mock(side_effect=AssertionError(f"Preview accessed {name}")))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as session:
        yield session


@pytest.mark.asyncio
async def test_preview_returns_exact_utc_and_local_times_without_persistence(client):
    response = await client.post(URL, json={**PAYLOAD, "cron": "  0\t9  * * 1-5  "})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "cron": "0 9 * * 1-5",
        "timezone": "Asia/Shanghai",
        "start_at": "2026-09-12T00:00:00Z",
        "occurrences": [
            {"run_at": "2026-09-14T01:00:00Z", "local_time": "2026-09-14T09:00:00+08:00"},
            {"run_at": "2026-09-15T01:00:00Z", "local_time": "2026-09-15T09:00:00+08:00"},
            {"run_at": "2026-09-16T01:00:00Z", "local_time": "2026-09-16T09:00:00+08:00"},
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(("auth", "status"), [("anonymous", 401), ("denied", 403)])
async def test_preview_enforces_authentication_and_read_permission(client, auth, status):
    response = await client.post(URL, json=PAYLOAD, headers={"x-test-auth": auth})
    assert response.status_code == status


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "override",
    [
        {"count": 0},
        {"count": 11},
        {"count": True},
        {"count": "3"},
        {"cron": ""},
        {"cron": " " * 257},
        {"cron": "0 0 * * * *"},
        {"cron": "61 * * * *"},
        {"cron": "0 0 31 2 *"},
        {"timezone": "Not/A_Zone"},
        {"timezone": "../UTC"},
        {"timezone": "/UTC"},
        {"timezone": ""},
        {"timezone": "x" * 129},
        {"start_at": "2026-09-12T00:00:00"},
        {"start_at": "invalid"},
        {"start_at": "9999-12-31T23:59:59Z"},
    ],
)
async def test_preview_rejects_invalid_or_unfulfillable_inputs(client, override):
    response = await client.post(URL, json={**PAYLOAD, **override})
    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_preview_default_reference_is_captured_once_and_count_defaults_to_five(client, monkeypatch):
    class FixedDatetime(datetime):
        calls = 0

        @classmethod
        def now(cls, tz=None):
            cls.calls += 1
            return datetime(2026, 9, 12, 0, 0, tzinfo=UTC)

    monkeypatch.setattr(scheduled_tasks, "datetime", FixedDatetime)
    response = await client.post(URL, json={"cron": "0 * * * *", "timezone": "UTC"})
    assert response.status_code == 200, response.text
    data = response.json()
    assert FixedDatetime.calls == 1
    assert data["start_at"] == "2026-09-12T00:00:00Z"
    assert [row["run_at"] for row in data["occurrences"]] == [f"2026-09-12T0{hour}:00:00Z" for hour in range(1, 6)]


@pytest.mark.asyncio
async def test_preview_normalizes_offset_reference_and_excludes_reference_instant(client):
    response = await client.post(URL, json={**PAYLOAD, "cron": "0 * * * *", "count": 1, "start_at": "2026-09-12T08:00:00+08:00"})
    assert response.status_code == 200, response.text
    assert response.json()["start_at"] == "2026-09-12T00:00:00Z"
    assert response.json()["occurrences"][0]["run_at"] == "2026-09-12T01:00:00Z"


@pytest.mark.asyncio
@pytest.mark.parametrize("start_at", ["2026-03-07T12:00:00Z", "2026-10-31T12:00:00Z"])
async def test_preview_preserves_scheduler_dst_semantics(client, start_at):
    cron = "30 2 * * *"
    zone = "America/New_York"
    cursor = datetime.fromisoformat(start_at)
    expected = []
    for _ in range(10):
        cursor = next_run_at("cron", {"cron": cron}, zone, now=cursor)
        expected.append(cursor)
    response = await client.post(URL, json={"cron": cron, "timezone": zone, "count": 10, "start_at": start_at})
    assert response.status_code == 200, response.text
    rows = response.json()["occurrences"]
    assert [datetime.fromisoformat(row["run_at"]) for row in rows] == expected
    assert [row["local_time"] for row in rows] == [instant.astimezone(ZoneInfo(zone)).isoformat() for instant in expected]


@pytest.mark.asyncio
async def test_preview_calculates_off_the_request_thread(client, monkeypatch):
    import threading

    request_thread = threading.get_ident()
    observed = []
    original = scheduled_tasks.compute_next_run_at

    def calculate(*args, **kwargs):
        observed.append(threading.get_ident())
        return original(*args, **kwargs)

    monkeypatch.setattr(scheduled_tasks, "compute_next_run_at", calculate)
    response = await client.post(URL, json=PAYLOAD)
    assert response.status_code == 200, response.text
    assert len(observed) == 3
    assert all(ident != request_thread for ident in observed)


@pytest.mark.asyncio
async def test_preview_first_occurrence_matches_task_creation_at_same_clock(client, monkeypatch):
    from unittest.mock import AsyncMock

    from _router_auth_helpers import call_unwrapped

    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 9, 12, 0, 0, tzinfo=UTC)

    monkeypatch.setattr(scheduled_tasks, "datetime", FixedDatetime)
    response = await client.post(URL, json={"cron": PAYLOAD["cron"], "timezone": PAYLOAD["timezone"], "count": 1})
    assert response.status_code == 200, response.text
    # Only the separate creation below is allowed to acquire persistence dependencies.
    repo = SimpleNamespace(create=AsyncMock(return_value={"id": "task-preview"}), automatic_runs_used_for=AsyncMock(return_value={}), get_active_run_status=AsyncMock(return_value=None))
    monkeypatch.setattr(scheduled_tasks, "get_scheduled_task_repo", lambda request: repo)
    monkeypatch.setattr(scheduled_tasks, "is_scheduler_running", lambda request: True)
    monkeypatch.setattr(scheduled_tasks, "get_thread_store", lambda request: None)
    monkeypatch.setattr(scheduled_tasks, "get_config", lambda: SimpleNamespace(scheduler=SimpleNamespace(min_once_delay_seconds=60)))
    request = SimpleNamespace(state=SimpleNamespace(auth=AuthContext(user=SimpleNamespace(id="preview-user"))))
    body = scheduled_tasks.ScheduledTaskCreateRequest(title="Example", prompt="Example", schedule_type="cron", schedule_spec={"cron": PAYLOAD["cron"]}, timezone=PAYLOAD["timezone"])
    await call_unwrapped(scheduled_tasks.create_scheduled_task, request=request, body=body)
    assert repo.create.await_args.kwargs["next_run_at"] == datetime.fromisoformat(response.json()["occurrences"][0]["run_at"])


# A one-time preview must resolve a wall time in the task's zone with the
# same installed tz database admission and the scheduler use, so the form
# can show the exact instant before saving without shipping tz data.
ONCE_URL = "/api/scheduled-tasks/preview-once"
ONCE_PAYLOAD = {"run_at": "2027-07-15T09:30:00", "timezone": "Asia/Shanghai"}


@pytest.mark.asyncio
async def test_preview_once_resolves_wall_time_in_task_zone(client):
    response = await client.post(ONCE_URL, json=ONCE_PAYLOAD)
    assert response.status_code == 200, response.text
    # Asia/Shanghai has a fixed offset, so the instants are tzdata-version stable.
    assert response.json() == {
        "run_at": "2027-07-15T01:30:00Z",
        "local_time": "2027-07-15T09:30:00+08:00",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("run_at", "expected_run_at", "expected_local"),
    [
        # An explicit offset is an instant: kept, not re-read in the zone.
        ("2027-07-15T09:30:00+09:00", "2027-07-15T00:30:00Z", "2027-07-15T08:30:00+08:00"),
        ("2027-07-15T09:30:00Z", "2027-07-15T09:30:00Z", "2027-07-15T17:30:00+08:00"),
        # Minute precision survives like admission keeps it.
        ("2027-07-15T09:30", "2027-07-15T01:30:00Z", "2027-07-15T09:30:00+08:00"),
    ],
)
async def test_preview_once_keeps_explicit_instants_and_normalizes(client, run_at, expected_run_at, expected_local):
    response = await client.post(ONCE_URL, json={"run_at": run_at, "timezone": "Asia/Shanghai"})
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["run_at"] == expected_run_at
    assert data["local_time"] == expected_local


@pytest.mark.asyncio
async def test_preview_once_rejects_nonexistent_wall_time_like_admission(client):
    # 02:30 does not exist on the 2027 spring-forward day in New York; the
    # coded error matches what creating a task with the same run_at raises.
    response = await client.post(ONCE_URL, json={"run_at": "2027-03-14T02:30:00", "timezone": "America/New_York"})
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "invalid_schedule"


@pytest.mark.asyncio
@pytest.mark.parametrize("override", [{"timezone": "Not/A_Zone"}, {"timezone": "../UTC"}, {"timezone": ""}, {"run_at": "not-a-date"}])
async def test_preview_once_rejects_invalid_inputs(client, override):
    response = await client.post(ONCE_URL, json={**ONCE_PAYLOAD, **override})
    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_preview_once_is_advisory_about_past_times(client):
    # The preview resolves; only admission rejects a past once schedule.
    response = await client.post(ONCE_URL, json={"run_at": "2020-01-01T09:30:00", "timezone": "Asia/Shanghai"})
    assert response.status_code == 200, response.text
    assert response.json()["run_at"] == "2020-01-01T01:30:00Z"


@pytest.mark.asyncio
@pytest.mark.parametrize(("auth", "status"), [("anonymous", 401), ("denied", 403)])
async def test_preview_once_enforces_authentication_and_read_permission(client, auth, status):
    response = await client.post(ONCE_URL, json=ONCE_PAYLOAD, headers={"x-test-auth": auth})
    assert response.status_code == status
