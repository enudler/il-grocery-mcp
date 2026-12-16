FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
ARG BUILD_SHA=dev
ENV MCP_TRANSPORT=http PORT=3000 GROCERY_DATA_DIR=/data BUILD_SHA=$BUILD_SHA
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 3000
USER node
CMD ["node", "src/index.js"]
