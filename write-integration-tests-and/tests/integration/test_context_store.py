import os
import time
import uuid
import pytest
import httpx

BASE = os.getenv("CTX_STORE_URL", "http://localhost:8080")
P = lambda p: f"{BASE}/v1{p}"

@pytest.fixture(scope="session")
def client():
    with httpx.Client(base_url=BASE, timeout=10) as c:
        yield c

@pytest.fixture
def project_id():
    return f"proj-{uuid.uuid4().hex[:8]}"

def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

def test_create_and_retrieve_context(client, project_id):
    payload = {
        "project_id": project_id,
        "namespace": "decisions",
        "key": "arch-choice",
        "value": {"db": "postgres", "cache": "redis"},
        "metadata": {"agent": "architect", "session": "s1"}
    }
    r = client.post(P("/context"), json=payload)
    assert r.status_code == 201
    data = r.json()
    assert data["key"] == "arch-choice"
    assert data["revision"] == 1

    r2 = client.get(P(f"/context/{project_id}/decisions/arch-choice"))
    assert r2.status_code == 200
    assert r2.json()["value"]["db"] == "postgres"

def test_update_context(client, project_id):
    client.post(P("/context"), json={
        "project_id": project_id, "namespace": "configs",
        "key": "timeout", "value": 30
    })
    r = client.put(P("/context"), json={
        "project_id": project_id, "namespace": "configs",
        "key": "timeout", "value": 60,
        "metadata": {"agent": "tuner", "reason": "performance"}
    })
    assert r.status_code == 200
    assert r.json()["revision"] == 2

    r2 = client.get(P(f"/context/{project_id}/configs/timeout"))
    assert r2.json()["value"] == 60

def test_delete_context(client, project_id):
    client.post(P("/context"), json={
        "project_id": project_id, "namespace": "artifacts",
        "key": "temp-build", "value": "data"
    })
    r = client.delete(P(f"/context/{project_id}/artifacts/temp-build"))
    assert r.status_code == 204
    r2 = client.get(P(f"/context/{project_id}/artifacts/temp-build"))
    assert r2.status_code == 404

def test_list_by_namespace(client, project_id):
    for i in range(3):
        client.post(P("/context"), json={
            "project_id": project_id, "namespace": "decisions",
            "key": f"d{i}", "value": f"val{i}"
        })
    r = client.get(P(f"/context/{project_id}/decisions"))
    assert r.status_code == 200
    assert len(r.json()["items"]) == 3

def test_sync_pull(client, project_id):
    client.post(P("/context"), json={
        "project_id": project_id, "namespace": "configs",
        "key": "region", "value": "us-east-1",
        "metadata": {"agent": "infra", "session": "s2"}
    })
    r = client.post(P("/sync/pull"), json={
        "project_id": project_id,
        "since_revision": 0
    })
    assert r.status_code == 200
    items = r.json()["changes"]
    assert len(items) >= 1

def test_sync_push_and_conflict(client, project_id):
    r = client.post(P("/sync/push"), json={
        "project_id": project_id, "namespace": "decisions",
        "key": "lang", "value": "python",
        "base_revision": 0,
        "metadata": {"agent": "dev1", "session": "s3"}
    })
    assert r.status_code in (201, 200)
    rev = r.json()["revision"]

    r2 = client.post(P("/sync/push"), json={
        "project_id": project_id, "namespace": "decisions",
        "key": "lang", "value": "rust",
        "base_revision": rev,
        "metadata": {"agent": "dev2", "session": "s4"}
    })
    assert r2.status_code in (201, 200)

    r3 = client.post(P("/sync/push"), json={
        "project_id": project_id, "namespace": "decisions",
        "key": "lang", "value": "go",
        "base_revision": rev,
        "metadata": {"agent": "dev3", "session": "s5"}
    })
    assert r3.status_code == 409

def test_revision_history(client, project_id):
    for v in [1, 2, 3]:
        client.put(P("/context"), json={
            "project_id": project_id, "namespace": "configs",
            "key": "scale", "value": v
        })
    r = client.get(P(f"/context/{project_id}/configs/scale/history"))
    assert r.status_code == 200
    assert len(r.json()["revisions"]) == 3

def test_bulk_artifacts(client, project_id):
    artifacts = [{"key": f"schema-v{v}", "value": {"version": v}} for v in range(1, 4)]
    r = client.post(P("/context/bulk"), json={
        "project_id": project_id, "namespace": "artifacts",
        "items": artifacts,
        "metadata": {"agent": "migrator"}
    })
    assert r.status_code == 201
    assert r.json()["created"] == 3