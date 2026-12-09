#!/usr/bin/env python3
from http.server import BaseHTTPRequestHandler, HTTPServer
import subprocess

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        subprocess.Popen([/data/agora/deploy.sh], stdout=open(/var/log/agora-deploy.log, a), stderr=subprocess.STDOUT)
        self.send_response(202)
        self.send_header(Content-Type, application/json)
        self.end_headers()
        self.wfile.write(b{"ok":true,"status":"deploying"}\n)
    def log_message(self, format, *args):
        pass

HTTPServer((127.0.0.1, 4301), Handler).serve_forever()
EOF
chmod +x /data/agora/deploy-hook.py
cat << \EOF\' > /etc/systemd/system/agora-deploy-hook.service
[Unit]
Description=Agora Local Deploy Hook
After=network.target

[Service]
ExecStart=/usr/bin/python3 /data/agora/deploy-hook.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now agora-deploy-hook && systemctl is-active agora-deploy-hook
