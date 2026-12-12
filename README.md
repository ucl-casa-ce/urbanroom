# Urban Room Footfall Dashboard

Simple Node.js + Express dashboard plotting line-crossing visitor counts from a Milesight VS121 people counter stored in InfluxDB v2.

Hosted at [https://urbanroom.cetools.org](https://urbanroom.cetools.org) via Portainer using the container image `ghcr.io/ucl-casa-ce/urbanroom:latest`.

![Camera view](/images/camera-line-view.jpeg)

## Data Source (InfluxDB v2)

- **Bucket**: `ce_bucket` (override with `INFLUX_BUCKET`)
- **Measurement**: `mqtt_consumer` (override with `INFLUX_MEASUREMENT`)
- **Device tag**: `milesight-occupancy-counter = v3/milesight-occupancy-counter@ttn/devices/urban-room/up`
- **Fields**:
  - `uplink_message_decoded_payload_line_in` / `uplink_message_decoded_payload_line_out` (event-triggered ~15s crossings used by `analytics.js` to estimate sustained visits, filter doorway pop-ins and short re-entry loops, and reconstruct occupancy & visitor-hours)
  - `uplink_message_decoded_payload_in` / `uplink_message_decoded_payload_out` & `line_total_*` (periodic ~10m summaries used for sensor heartbeat status)

## Local Development

1. Copy the example environment file and add your InfluxDB credentials:
   ```bash
   cp .env.example .env
   ```
2. Install dependencies and start the server:
   ```bash
   npm install
   npm start
   ```
3. Open `http://localhost:3000`.

## Docker & Portainer Deployment

Pushing to `main` triggers `.github/workflows/docker-publish.yml`, which builds and pushes:

```text
ghcr.io/ucl-casa-ce/urbanroom:latest
```

In Portainer, configure the container with port `3000` exposed and the following environment variables:

- `INFLUX_URL`
- `INFLUX_TOKEN`
- `INFLUX_ORG`
- *(Optional)* `INFLUX_BUCKET` (defaults to `ce_bucket`), `TIMEZONE` (defaults to `Europe/London`)

The container includes a `HEALTHCHECK` against `GET /health`.

![Dashboard screenshot](/images/urban-room-daily.jpeg)