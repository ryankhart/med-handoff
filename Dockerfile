# Med Handoff server. Data (database, backups, push keys, revocation log) lives in /data:
# mount a volume there so it survives updates.
#   docker build -t med-handoff .
#   docker run -d --name med-handoff --restart unless-stopped -p 8795:8795 -v med-handoff-data:/data med-handoff
FROM node:22-slim

ENV NODE_ENV=production PORT=8795 HOST=0.0.0.0 DATA_DIR=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY scripts/restore.js ./scripts/restore.js

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8795

# Marks the container unhealthy if the server stops answering (docker ps shows it; an orchestrator can restart it).
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/config').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/server.js"]
