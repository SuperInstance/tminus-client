FROM node:20-alpine AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
USER node
# The image holds the CLI: docker run -it <image> node src/cli.js --url ws://<host>:8765
CMD ["node", "src/cli.js"]
