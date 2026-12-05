"""An ACP agent for the checks of the search of the threads: every prompt is answered with an echo.

usage: search_agent_test.py --agent
"""

import json
import secrets
import sys


def agent():
    identity = "search-fixture-" + secrets.token_hex(4)
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo=dict(name="search-fixture", version="1"))
        elif method == "session/new":
            result = dict(sessionId=identity)
        elif method == "session/prompt":
            text = "\n".join(part["text"] for part in request["params"]["prompt"] if part["type"] == "text")

            def say(chunk):
                update = dict(sessionUpdate="agent_message_chunk", content=dict(type="text", text=chunk))
                print(json.dumps(dict(jsonrpc="2.0", method="session/update", params=dict(sessionId=identity, update=update)), ensure_ascii=False), flush=True)

            if "hold-turn" in text:
                # a turn that never ends: one chunk of the answer and no result (the check of the search of an open turn)
                say("ответ не закончен")
                continue
            words = text.split()
            answer = "Эхо агента: " + " ".join(words[-6:]) if words else "Эхо агента"
            say(answer[:40] + " ")
            say(answer[40:])
            result = dict(stopReason="end_turn")
        elif "id" in request:
            print(json.dumps(dict(jsonrpc="2.0", id=request["id"], error=dict(code=-32601, message="method unavailable"))), flush=True)
            continue
        else:
            continue
        print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=result)), flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--agent":
        agent()
    else:
        raise SystemExit("usage: search_agent_test.py --agent")
