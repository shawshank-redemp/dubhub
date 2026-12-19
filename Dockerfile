# Optional: one container with the Hono API + the built demo page (Render runs it without Docker).
# The database is chosen by env: DB_TARGET=local (file DB_PATH) or DB_TARGET=turso.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
# Dev dependencies are needed for the build (vite); tsx (runs the server) is a regular dependency.
RUN npm ci --include=dev
COPY . .
RUN npm run build
ENV NODE_ENV=production
EXPOSE 8787
CMD ["npm", "start"]
