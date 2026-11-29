"""AIstory-owned fixture launcher for the frozen combined LocalDrama App.

This starts the *actual* extracted ``candidate/server.App`` with the frozen
``handler_for(app)`` on ``127.0.0.1:0`` in its own process, using a fresh temp
data root and an explicit synthetic private service configuration. It reuses the
package's existing CPU media fixture runtime (``context/test_local_drama_host.py``)
and adds only:

* call counters for keyframe/video/compose (written to a fixture file), so the
  consumer test can prove "zero generation before fixture approval";
* a provisioning-only mode (``projectProvisioning`` settings block) with empty
  static mappings, no media recipe and a read-only ``provision_status``
  projection, used by the ``local-drama-project-r1`` consumer evidence;
* a clearly-labelled server-side fixture approval/swap control channel over
  files (NOT an HTTP server and NOT a human approval relay);
* atomic ready/status files so the Node consumer can find the ephemeral port.

No production package file is edited. No GPU, Comfy endpoint, public network or
real credential is used.
"""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import traceback
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path


def _atomic_write(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with temp.open("w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: local-drama-app-fixture-server.py <settings.json>")
        return 2
    settings = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    package_root = Path(settings["packageRoot"]).resolve()
    data_root = Path(settings["dataRoot"]).resolve()
    ready_file = Path(settings["readyFile"]).resolve()
    error_file = Path(settings["errorFile"]).resolve()
    command_file = Path(settings["commandFile"]).resolve()
    command_result_file = Path(settings["commandResultFile"]).resolve()
    stop_file = Path(settings["stopFile"]).resolve()
    counters_file = Path(settings["countersFile"]).resolve()
    status_file = Path(settings["statusFile"]).resolve()

    sys.path.insert(0, str(package_root / "candidate"))
    sys.path.insert(0, str(package_root / "context"))

    import server as server_module  # noqa: E402
    from server import App, handler_for  # noqa: E402
    from test_local_drama_host import (  # noqa: E402
        FFMPEG,
        FFPROBE,
        FixtureRuntime,
    )

    if FFMPEG:
        os.environ["PATH"] = (
            str(Path(FFMPEG).parent) + os.pathsep + os.environ.get("PATH", "")
        )

    data_root.mkdir(parents=True, exist_ok=True)
    # This Python build turns ``os.mkdir(path, 0o700)`` into an unreadable
    # directory on this host. The package's ReleaseCatalog only calls mkdir when
    # the directory is absent and then only lstat()s it, so pre-create the two
    # fixture-owned release directories with normal permissions. The extracted
    # package itself is not modified.
    releases = data_root / "releases"
    (releases / "blobs").mkdir(parents=True, exist_ok=True)
    (releases / "tmp").mkdir(parents=True, exist_ok=True)
    (data_root / "drama.runtime.json").write_text(
        json.dumps({"enabled": True}), encoding="utf-8"
    )

    counter_lock = threading.Lock()
    counters = {"keyframe": 0, "video": 0, "compose": 0}

    def write_counters() -> None:
        with counter_lock:
            snapshot = dict(counters)
        _atomic_write(counters_file, snapshot)

    class CountingFixtureRuntime(FixtureRuntime):
        """Package CPU runtime plus explicit call counters and a small delay."""

        def __init__(self, config):
            super().__init__(config)
            self.video_delay = float(settings.get("videoDelaySeconds", 0.0))

        def generate_keyframe(self, shot, references, output_dir, correlation_id):
            with counter_lock:
                counters["keyframe"] += 1
            write_counters()
            return super().generate_keyframe(
                shot, references, output_dir, correlation_id
            )

        def generate_video(self, shot, keyframe_path, output_dir, correlation_id):
            with counter_lock:
                counters["video"] += 1
            write_counters()
            if self.video_delay:
                time.sleep(self.video_delay)
            return super().generate_video(
                shot, keyframe_path, output_dir, correlation_id
            )

        def compose(self, *args, **kwargs):
            with counter_lock:
                counters["compose"] += 1
            write_counters()
            return super().compose(*args, **kwargs)

    runtime_config = {
        "enabled": True,
        "endpoint": "http://127.0.0.1:9",
        "stateDir": str(data_root / "runtime"),
        "ffmpeg": FFMPEG,
        "ffprobe": FFPROBE,
        "connectTimeoutSeconds": 0.5,
        "readTimeoutSeconds": 1.0,
        "imageWidth": 256,
        "imageHeight": 256,
        "videoWidth": 160,
        "videoHeight": 160,
        "composeWidth": 160,
        "composeHeight": 160,
    }
    runtime = CountingFixtureRuntime(runtime_config)
    original_loader = server_module.App.__dict__["_load_drama_runtime"]
    server_module.App._load_drama_runtime = staticmethod(
        lambda config: runtime
    )

    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    origin = "http://127.0.0.1:%d" % port
    app = App(data_root, origin, development=True)
    service_member = settings["serviceMember"]
    app.domain.ensure_member(service_member, "Aistory park-comfy fixture")
    provisioning = settings.get("projectProvisioning")
    project_id = None
    mapping_row = None
    if isinstance(provisioning, dict):
        # Provisioning-only fixture (local-drama-project-r1 evidence): one
        # synthetic service principal/member, empty static mappings and no
        # video/compose recipe. Nothing is created until the Node consumer
        # submits one canonical source binding over HTTP.
        provisioning_namespace = provisioning["namespace"]
        provisioning_principal_id = provisioning["principalId"]
        principals = {
            settings["token"]: {
                "principalId": provisioning_principal_id,
                "namespace": provisioning_namespace,
                "serviceMemberId": service_member,
                "enabled": True,
                "bindings": {},
            }
        }
        app.configure_local_drama(
            {
                "enabled": True,
                "principals": principals,
                "projectMappings": [],
                "projectProvisioning": {
                    "enabled": True,
                    "principals": [
                        {
                            "namespace": provisioning_namespace,
                            "principalId": provisioning_principal_id,
                            "serviceMemberId": service_member,
                            "enabled": True,
                            "policyRevision": int(
                                provisioning.get("policyRevision", 1)
                            ),
                            "allowedCreatorIssuers": list(
                                provisioning["allowedCreatorIssuers"]
                            ),
                            "mappingTemplate": dict(
                                provisioning.get(
                                    "mappingTemplate",
                                    {"characterBindings": {}},
                                )
                            ),
                        }
                    ],
                },
            }
        )
    else:
        project = app.domain.create_project(
            service_member, settings["projectTitle"]
        )
        project_id = str(project["id"])
        mapping = {
            "namespace": "aistory.park-comfy.service.v1",
            "principalId": "fixture-principal",
            "externalProjectId": settings["externalProjectId"],
            "projectId": project_id,
            "mappingRevision": 1,
            "enabled": True,
            "characterBindings": {},
            "videoRecipe": settings["videoRecipe"],
            "composeRecipe": settings["composeRecipe"],
        }
        review_relay = settings.get("reviewRelay")
        if isinstance(review_relay, dict):
            mapping["reviewRelay"] = review_relay
        principals = {
            settings["token"]: {
                "principalId": "fixture-principal",
                "namespace": "aistory.park-comfy.service.v1",
                "serviceMemberId": service_member,
                "enabled": True,
                "bindings": {},
            }
        }
        app.configure_local_drama(
            {
                "enabled": True,
                "principals": principals,
                "projectMappings": [mapping],
            }
        )
        mapping_key = (
            "aistory.park-comfy.service.v1",
            "fixture-principal",
            settings["externalProjectId"],
        )
        mapping_row = app.local_drama_import_service.project_mappings[
            mapping_key
        ]

    httpd = ThreadingHTTPServer(("127.0.0.1", port), handler_for(app))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    def production_public(production_id):
        return app.drama.get_production(service_member, project_id, production_id)

    def command_result(seq, ok, result=None, error=None):
        payload = {"seq": seq, "ok": bool(ok)}
        if result is not None:
            payload["result"] = result
        if error is not None:
            payload["error"] = error
        _atomic_write(command_result_file, payload)

    def handle_command(command):
        action = command.get("action")
        if action == "counters":
            with counter_lock:
                return dict(counters)
        if action == "status":
            with counter_lock:
                snapshot = dict(counters)
            result = {"counters": snapshot}
            production_id = command.get("productionId")
            if production_id:
                prod = production_public(production_id)
                result["production"] = {
                    "id": prod["id"],
                    "revision": prod["revision"],
                    "status": prod["status"],
                    "shots": [
                        {
                            "id": shot["id"],
                            "keyframeStatus": shot["keyframe"]["status"],
                            "keyframeApproved": shot["keyframe"].get("approved") is True,
                            "videoStatus": shot["video"]["status"],
                            "videoSha256": shot["video"].get("sha256"),
                        }
                        for shot in prod["shots"]
                    ],
                }
            return result
        if action == "approve_all":
            production_id = command["productionId"]
            approved = []
            for index in range(3):
                current = production_public(production_id)
                shot = current["shots"][index]
                app.drama.approve(
                    service_member,
                    project_id,
                    production_id,
                    shot["id"],
                    current["revision"],
                    "fxapprove_" + uuid.uuid4().hex,
                )
                approved.append(shot["id"])
            return {"approvedShotIds": approved}
        if action == "swap_videos":
            production_id = command["productionId"]
            with app.drama._lock:
                row = app.drama._conn.execute(
                    "SELECT * FROM drama_productions WHERE id=? AND project_id=?",
                    (production_id, project_id),
                ).fetchone()
                if row is None:
                    raise RuntimeError("fixture production not found")
                shots = json.loads(row["shots_json"])
                shots[0]["video"], shots[1]["video"] = (
                    shots[1]["video"],
                    shots[0]["video"],
                )
                app.drama._conn.execute(
                    "UPDATE drama_productions SET shots_json=? WHERE id=?",
                    (json.dumps(shots), production_id),
                )
            return {
                "mediaIds": [
                    shot["video"].get("mediaId")
                    for shot in production_public(production_id)["shots"]
                ]
            }
        if action in ("revoke_mapping", "enable_mapping"):
            if mapping_row is None:
                raise RuntimeError("fixture has no static project mapping")
            mapping_row["enabled"] = action == "enable_mapping"
            return {"enabled": mapping_row["enabled"]}
        if action in (
            "disable_review",
            "enable_review",
            "withdraw_issuer",
            "restore_issuer",
        ):
            if mapping_row is None:
                raise RuntimeError("fixture has no static project mapping")
            issuer = settings.get("reviewIssuer", "urn:aistory:reviewer:v1")
            if action == "disable_review":
                mapping_row["reviewRelay"] = {
                    "enabled": False,
                    "allowedReviewerIssuers": [],
                }
            elif action == "enable_review" or action == "restore_issuer":
                mapping_row["reviewRelay"] = {
                    "enabled": True,
                    "allowedReviewerIssuers": [issuer],
                }
            else:
                mapping_row["reviewRelay"] = {
                    "enabled": True,
                    "allowedReviewerIssuers": [],
                }
            return {"reviewRelay": mapping_row.get("reviewRelay")}
        if action == "reference_asset":
            production_id = command["productionId"]
            shot_id = command["shotId"]
            asset_id = command["assetId"]
            current = production_public(production_id)
            app.drama.reference(
                service_member,
                project_id,
                production_id,
                shot_id,
                current["revision"],
                "fxref_" + uuid.uuid4().hex,
                asset_id,
            )
            updated = production_public(production_id)
            return {
                "revision": updated["revision"],
                "shots": [
                    {
                        "id": shot["id"],
                        "keyframeAssetId": shot["keyframe"].get("assetId"),
                        "keyframeSha256": shot["keyframe"].get("sha256"),
                    }
                    for shot in updated["shots"]
                ],
            }
        if action == "close_review_journal":
            # Simulated process restart of the review journal only. Reopens the
            # same SQLite file so a committed receipt survives without a second
            # approve.
            service = app.local_drama_review_service
            if service is None:
                raise RuntimeError("review service is not configured")
            from local_drama_review import ReviewService
            path = service.journal_path
            service.close()
            restarted = ReviewService(
                app.local_drama_import_service,
                app.local_drama_host,
                app.drama,
                app.domain,
                app.assets,
                path,
            )
            app.local_drama_dispatcher.reviews = restarted
            app.local_drama_review_service = restarted
            return {"restarted": True}
        if action == "provision_status":
            # Safe fixture-side projection of the *same* Domain: it proves how
            # many factory projects/bindings/requests exist without exposing a
            # token, HTTP origin or media evidence.
            if not isinstance(provisioning, dict):
                raise RuntimeError("fixture is not in provisioning mode")
            namespace = provisioning["namespace"]
            principal_id = provisioning["principalId"]
            with app.domain._lock:
                projects = app.domain._conn.execute(
                    "SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL"
                ).fetchone()[0]
                bindings = app.domain._conn.execute(
                    "SELECT COUNT(*) FROM source_project_bindings "
                    "WHERE namespace=? AND principal_id=?",
                    (namespace, principal_id),
                ).fetchone()[0]
                request_rows = app.domain._conn.execute(
                    "SELECT external_project_id, project_id, mapping_revision, "
                    "request_id FROM source_project_requests "
                    "WHERE namespace=? AND principal_id=? ORDER BY rowid",
                    (namespace, principal_id),
                ).fetchall()
            productions = None
            try:
                with app.drama._lock:
                    productions = app.drama._conn.execute(
                        "SELECT COUNT(*) FROM drama_productions"
                    ).fetchone()[0]
            except Exception:
                productions = None
            with counter_lock:
                snapshot = dict(counters)
            return {
                "counters": snapshot,
                "projects": projects,
                "bindings": bindings,
                "requests": len(request_rows),
                "records": [
                    {
                        "externalProjectId": row[0],
                        "hostProjectId": row[1],
                        "mappingRevision": row[2],
                        "requestId": row[3],
                    }
                    for row in request_rows
                ],
                "productions": productions,
                "memberExists": bool(app.domain.member_exists(service_member)),
            }
        raise RuntimeError("unknown fixture action")

    def control_loop():
        seq = 0
        while not stop_file.exists():
            if command_file.exists():
                try:
                    command = json.loads(command_file.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    command = None
                if isinstance(command, dict) and isinstance(
                    command.get("seq"), int
                ) and command["seq"] > seq:
                    seq = command["seq"]
                    try:
                        result = handle_command(command)
                        command_result(seq, True, result=result)
                    except BaseException as exc:  # fixture diagnostics only
                        command_result(
                            seq,
                            False,
                            error=type(exc).__name__ + ": " + str(exc),
                        )
            time.sleep(0.02)

    write_counters()
    state = {
        "port": port,
        "origin": origin,
        "projectId": project_id,
        "provisioning": isinstance(provisioning, dict),
        "pid": os.getpid(),
    }
    _atomic_write(status_file, state)
    _atomic_write(ready_file, state)
    threading.Thread(target=control_loop, daemon=True).start()
    try:
        while not stop_file.exists():
            time.sleep(0.05)
    finally:
        server_module.App._load_drama_runtime = original_loader
        try:
            httpd.shutdown()
            httpd.server_close()
        except Exception:
            pass
        try:
            app.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except BaseException:
        try:
            error_file = Path(json.loads(
                Path(sys.argv[1]).read_text(encoding="utf-8")
            )["errorFile"]).resolve()
            _atomic_write(
                error_file,
                {"error": traceback.format_exc(limit=8)},
            )
        except Exception:
            pass
        raise
