# The web app's server, with its page. The build context is the repository's root, as the server
# needs the sibling python-bridge-tool:
#   docker build -f web-app/Dockerfile -t bridge-web-app .
# See "With Docker" in web-app/README.md for how to run it.
FROM node:22-bookworm-slim AS page

# Corepack brings the version of pnpm that package.json names.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

WORKDIR /build
# The packages get their own layer, rebuilt only when they change.
COPY web-app/package.json web-app/pnpm-lock.yaml web-app/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY web-app/vite.config.ts web-app/tsconfig.json ./
COPY web-app/frontend frontend
RUN pnpm build

FROM python:3.11-slim-bookworm

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore

# A new volume mounted at /data takes its owner from here, so that the user can write to it.
RUN useradd --uid 1001 --no-create-home --shell /usr/sbin/nologin bridge && \
    install -d -o bridge -g bridge /data

WORKDIR /app
# Editable, as in install.sh: the tool reads its ABIs from next to its source.
COPY python-bridge-tool python-bridge-tool
RUN pip install -e python-bridge-tool
COPY web-app/pyproject.toml web-app/README.md web-app/
COPY web-app/src web-app/src
RUN pip install -e web-app
COPY --from=page /build/src/bridge_web_app/static web-app/src/bridge_web_app/static

USER bridge
EXPOSE 8090

HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/api/health', timeout=4)"]

# One bridge for each .toml file in /etc/bridge-web-app. More flags, such as --hub-url, can follow
# the image's name.
ENTRYPOINT ["bridge-web-app", "--host", "0.0.0.0", "--port", "8090", "--config", "/etc/bridge-web-app", "--data", "/data"]
