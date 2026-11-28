FROM node:22-alpine AS frontend
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.11-slim
WORKDIR /app/backend
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/ ./
COPY --from=frontend /app/frontend/dist /app/frontend/dist

ENV LAB_RECALL_ENV=production \
    LAB_RECALL_FRONTEND_DIR=/app/frontend/dist \
    LAB_RECALL_PROGRESS_DIR=/data \
    PORT=5001

RUN mkdir -p /data && python validate_data.py
EXPOSE 5001
CMD ["sh", "-c", "gunicorn --bind 0.0.0.0:${PORT:-5001} --workers 1 --threads 4 app:app"]
