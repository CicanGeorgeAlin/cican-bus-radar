# CICAN BUS

**Dublin on the move.** A mobile-first, map-first public transport website built by CICAN GEORGE ALIN.

Production website: https://cicangeorgealin.github.io/cican-bus-radar/

## Product direction

The website is the primary product. It follows the map-first interaction model established by CICAN DUBLIN: the map is the main screen, with a compact search, simple map layers and a collapsible information panel. A separate native application is not part of this development phase.

## Current website capabilities

- Full-screen Dublin map with responsive mobile and desktop layouts.
- Search across published bus stops, scheduled routes and available live vehicles.
- Clustered stop markers to keep the map responsive at city scale.
- Route geometry is simplified and loaded only when a route is selected, keeping initial mobile downloads small.
- Nearby stop list, route catalogue and per-stop scheduled departures for the current Dublin service date.
- Location button, zoom controls and route/stop detail cards.
- Live vehicle positions are shown only when the authenticated NTA Worker is configured and returns valid coordinates.
- Live refresh is quota-conscious, avoids overlapping requests and pauses while the page is hidden.

## Data architecture

### Static network data

The daily data workflow downloads the official TFI GTFS Schedule archive:

https://www.transportforireland.ie/transitData/Data/GTFS_All.zip

The builder in `scripts/build_gtfs.py` extracts bus stops, bus routes, the most-used route shape per direction, and the current-day scheduled departures in the Dublin metropolitan bounding area. Geometry is simplified and timetable data is partitioned into 16 stop shards to avoid downloading the entire schedule when the map opens:

- `data/stops.json`
- `data/routes.json`
- `data/route-shapes.geojson` (simplified route variants, fetched on demand)
- `data/schedules/00.json` through `data/schedules/15.json` (per-stop schedule shards, fetched only when a stop is opened)
- `data/meta.json`

The workflow runs daily and can also be started manually from GitHub Actions. A small regression test suite runs before each build. Static schedule data describes planned service and geography; it is not proof that a vehicle is operating. The service date is published in `data/meta.json` and the site refuses to show a stale day's schedule as today's timetable.

### Real-time data

The browser calls the Cloudflare Worker at:

- `/health`
- `/api/vehicles`
- `/api/trip-updates` (reserved for verified live departure integration)

The Worker is the only component that should hold the NTA API secret. Never put API keys, tokens or credentials in this public repository or browser code.

**Live GPS is not considered active until the Worker health response reports `configured: true` and the vehicle endpoint returns valid vehicle coordinates.** A missing or stale vehicle observation is not evidence that a bus has been withdrawn or cancelled.

### Current integration status

The website and static-data pipeline are committed. The last known Worker health check returned `configured: false`; therefore live vehicle positions and real-time departures must remain clearly marked as unavailable until the private Worker configuration is completed and verified.

## Testing

Run the static data builder tests:

```bash
python -m unittest discover -s tests -v
```

Build the dataset locally from a downloaded official archive:

```bash
python scripts/build_gtfs.py GTFS_All.zip data
```

The GitHub Actions workflow runs the tests before downloading and processing the official feed. The Pages workflow deploys the website after repository updates.

## Licensing and attribution

The TFI/NTA GTFS Schedule dataset is published under Creative Commons Attribution 4.0 (CC BY 4.0). Public-facing use must retain appropriate attribution.

Contains Irish Public Sector Data licensed under a Creative Commons Attribution 4.0 International (CC BY 4.0) licence.

NTA data is provided as is. The National Transport Authority is not responsible for errors or inaccuracies.

Official sources:
- https://data.gov.ie/dataset/nta-gtfs
- https://www.transportforireland.ie/transitData/PT_Data.html
- https://developer.nationaltransport.ie/
- https://developer.nationaltransport.ie/usagepolicy

Map tiles: © OpenStreetMap contributors; basemap styling by CARTO.

## Deployment

GitHub Pages is deployed from the repository root using the workflow in `.github/workflows/pages.yml`.

The official network-data refresh is defined in `.github/workflows/refresh-gtfs.yml`.
