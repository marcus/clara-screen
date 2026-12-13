"""Disposable Tart lifecycle. Only Tart's own private stdout supplies an endpoint."""
import json
import os
import re
import selectors
import subprocess as sp
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

BASE = "clara-screen-lab"


def tart(*args):
    return sp.run(["tart", *args], capture_output=True, check=True, timeout=80).stdout


def states():
    return {row["Name"]: row["State"] for row in json.loads(tart("list", "--format", "json"))
            if row["Source"] == "local"}


def endpoint(raw):
    url = urlsplit(raw.decode("ascii"))
    if (url.scheme != "vnc" or url.hostname not in ("localhost", "127.0.0.1")
            or not url.port or url.port < 49152 or url.path not in ("", "/")
            or url.query or url.fragment or not url.password):
        raise ValueError("unexpected display")
    return f"127.0.0.1::{url.port}", url.password


def display(pipe):
    data = b""
    deadline = time.monotonic() + 25
    with selectors.DefaultSelector() as selector:
        selector.register(pipe, selectors.EVENT_READ)
        while time.monotonic() < deadline and len(data) < 65536:
            if not selector.select(1):
                continue
            block = os.read(pipe.fileno(), 4096)
            if not block:
                break
            data += block
            match = re.search(rb"vnc://\S+(?=\s)", data)
            if match:
                return endpoint(match[0])
    raise TimeoutError()


@contextmanager
def guest(folder, report):
    from vncdotool import api
    os.environ["TART_NO_AUTO_PRUNE"] = "1"
    if not Path(os.environ["TART_HOME"]).is_absolute():
        raise ValueError()
    name = BASE + "-trial-" + uuid.uuid4().hex
    initial = states()
    if initial.get(BASE) != "stopped" or name in initial:
        raise RuntimeError()
    report.update(clone=name, stage="clone")
    proc = None
    try:
        tart("clone", BASE, name)
        if states().get(name) != "stopped":
            raise RuntimeError()
        report.update(stage="display")
        proc = sp.Popen(["tart", "run", name, "--no-graphics", "--no-audio",
                         "--no-clipboard", "--no-usb-accessories", "--net-host",
                         "--vnc-experimental", "--dir", str(folder)],
                        stdout=sp.PIPE, stderr=sp.STDOUT)
        server, password = display(proc.stdout)
        client = api.connect(server, password=password, timeout=10)
        try:
            yield client
        finally:
            client.disconnect()
    finally:
        if proc:
            if proc.poll() is None:
                try:
                    sp.run(["tart", "stop", name], capture_output=True, timeout=12)
                    proc.wait(6)
                except sp.TimeoutExpired:
                    proc.terminate()
                    try:
                        proc.wait(5)
                    except sp.TimeoutExpired:
                        proc.kill()
                        proc.wait(5)
            proc.stdout.close()
        if states().get(name) == "stopped":
            tart("delete", name)
        final = states()
        report.update(deleted=name not in final, baseStopped=final.get(BASE) == "stopped")
