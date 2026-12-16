# A preinstalled local image can be supplied when package mirrors are unavailable.
ARG TEAMWORK_BASE_IMAGE=alpine:3.22
FROM ${TEAMWORK_BASE_IMAGE}
USER root
RUN if ! command -v git >/dev/null || ! command -v python3 >/dev/null; then apk add --no-cache git python3; fi
WORKDIR /tmp
COPY server/teamwork/git-worker.py /opt/teamwork/git-worker.py
ENTRYPOINT ["python3", "/opt/teamwork/git-worker.py"]
