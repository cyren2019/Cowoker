FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --no-audit --no-fund

COPY src ./src

CMD ["node", "src/client.mjs"]
