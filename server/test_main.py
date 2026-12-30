from fastapi.testclient import TestClient

from main import app


client = TestClient(app)


def test_health():
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
    assert response.json()["database"] == "sqlite"


def test_profile():
    response = client.get("/api/profile")
    assert response.status_code == 200
    assert response.json()["name"] == "Priya Gawhane"
    assert response.json()["cv_source_available"] is True


def test_create_and_delete_conversation():
    created = client.post("/api/conversations", json={"mode": "text"})
    assert created.status_code == 200
    conversation_id = created.json()["conversation_id"]

    detail = client.get(f"/api/conversations/{conversation_id}")
    assert detail.status_code == 200
    assert detail.json()["conversation_id"] == conversation_id

    deleted = client.delete(f"/api/conversations/{conversation_id}")
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True
