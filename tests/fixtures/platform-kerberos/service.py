"""A disposable SPNEGO acceptor. Return the nonce only for the fixture principal."""
import base64
import http.server
import secrets

import gssapi


class Service(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        header = self.headers.get("Authorization", "")
        if not header.startswith("Negotiate "):
            self.send_response(401)
            self.send_header("WWW-Authenticate", "Negotiate")
            self.end_headers()
            return
        try:
            context = gssapi.SecurityContext(usage="accept")
            token = context.step(base64.b64decode(header[10:], validate=True))
            if not context.complete or str(context.initiator_name) != "agent@EXAMPLE.TEST":
                raise ValueError("unapproved principal")
        except (ValueError, gssapi.exceptions.GSSError):
            self.send_error(403)
            return
        nonce = secrets.token_hex(24)
        with open("/run/realm/receipts", "a", encoding="ascii") as receipts:
            receipts.write(f"{context.initiator_name} {nonce}\n")
        self.send_response(200)
        if token:
            self.send_header("WWW-Authenticate", "Negotiate " + base64.b64encode(token).decode())
        self.end_headers()
        self.wfile.write(nonce.encode())


http.server.HTTPServer(("0.0.0.0", 8080), Service).serve_forever()
