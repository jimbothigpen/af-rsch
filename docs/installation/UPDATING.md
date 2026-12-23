# Updating

Fetch the required repository revision.

Run `npm ci`.

Run `npm test`.

Run `npm run build`.

Build the primary image with `Dockerfile`.

Deploy the image through the approved deployment workflow.

Probe `GET /api/health`.

Probe `GET /api/ready`.
