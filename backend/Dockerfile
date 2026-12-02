FROM python:3.12-slim
# FFmpeg with libx264/libx265/prores/libass/freetype, plus fonts for titles and captions
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-inter fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN useradd -m coregrow && mkdir -p /data/storage /data/work && chown -R coregrow /data
USER coregrow
ENV STORAGE_LOCAL_ROOT=/data/storage WORK_DIR=/data/work
EXPOSE 8000
CMD ["sh", "-c", "alembic upgrade head && uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers"]
