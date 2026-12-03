# CICAN BUS

**Dublin on the move.** A mobile-first, map-first Dublin Bus tracker built by CICAN GEORGE ALIN.

Production website: https://cicangeorgealin.github.io/cican-bus-radar/

## Product direction

The website is the primary product. It follows the map-first interaction model established by CICAN DUBLIN: the map is the main screen, with a compact search, simple map layers and a collapsible information panel. A separate native application is not part of this development phase.

## Current website capabilities

- Full-screen Dublin map with responsive mobile and desktop layouts.
- Search across official Dublin Bus stops, routes and available live vehicles.
- Clustered stop markers to keep the map responsive at city scale.
- Route geometry is simplified and loaded only when a route is selected, keeping initial mobile downloads small.
- Nearby stop list, multi-operator route catalogue, official scheduled departures and fresh NTA arrival predictions where the authenticated feed supplies them.
- Google Maps-style journey planning for the Greater Dublin catchment, including bus, Luas and rail legs, scheduled departures, walking access and up to two transfers.
- Date and leave-time selection, with service calendars and exception dates evaluated from the official GTFS feed.
- Location button, zoom controls and route/stop detail cards.
- Live vehicle positions use the authenticated NTA Worker when configured, with a fallback to the verified public snapshots published by the original CICAN BUS feed pipeline.
- Live refresh is quota-conscious, avoids overlapping requests and pauses while the page is hidden.

## Data architecture

### Static network data

The daily data workflow downloads the official TFI GTFS Schedule archive:

https://www.transportforireland.ie/transitData/Data/GTFS_All.zip

The builder in `scripts/build_gtfs.py` uses the official TFI `GTFS_All.zip` static schedule archive. It includes bus, tram, subway and rail routes that serve the Greater Dublin catchment, and retains complete trip stop sequences for those routes so journeys can continue beyond the local boundary. Official stop coordinates are copied unchanged from `stops.txt`. It builds the active-day departure timetable and a date-aware journey index. Stop departures are partitioned into 128 shards. Journey route patterns are stored in individually gzip-compressed route shards and loaded on demand, avoiding a large monolithic download:

- `data/stops.json`
- `data/routes.json`
- `data/route-shapes.geojson` (simplified route variants, fetched on demand)
- `data/schedules/00.json` through `data/schedules/127.json` (128 compact timetable partitions, fetched only when a stop is opened)
- `data/journey-index.json` (stop-to-route lookup, route metadata, service calendars and journey stop coordinates)
- `data/journey-routes/*.json.gz` (compressed route-pattern and trip schedules, fetched only when a journey search reaches that route)
- `data/meta.json`

The workflow runs daily and can also be started manually from GitHub Actions. A build is rejected if the official feed produces zero active scheduled departures, preventing an empty timetable from silently replacing a valid one. A small regression test suite runs before each build. Static schedule data describes planned service and geography; it is not proof that a vehicle is operating. Journey options are timetable-based estimates and do not claim live delay adjustments unless the matching real-time feed provides verified data. The service date is published in `data/meta.json` and the site refuses to show a stale day's schedule as today's timetable.

### Real-time data

The browser prefers the Cloudflare Worker when its `/health` endpoint reports `configured: true`. The Worker keeps the NTA subscription key private and exposes read-only `/api/vehicles` and `/api/trip-updates` endpoints.

If the Worker is not configured or unavailable, the website reads the verified public snapshots from the original CICAN BUS data pipeline:

- `https://cicangeorgealin.github.io/cican-bus/data/vehicles.json`
- `https://cicangeorgealin.github.io/cican-bus/data/arrivals.json`

That pipeline retrieves official NTA GTFS-Realtime VehiclePositions and TripUpdates using the repository secret `NTA_API_KEY`, validates Dublin Bus route IDs, GPS coordinates and timestamps, and publishes snapshots through GitHub Pages. It waits at least 65 seconds between NTA requests to respect the published token rate limit.

The upstream NTA snapshot workflow is scheduled every five minutes; the map checks for a newer published snapshot every 65 seconds. It only displays GPS observations no older than five minutes and only accepts a snapshot no older than seven minutes. Stale snapshots are hidden and clearly labelled; vehicle positions are never interpolated or invented. NTA arrival predictions are matched to official stop IDs and are displayed only while the arrival snapshot is fresh. Scheduled timetable departures remain available as a separate fallback.

The NTA API key must never be added to this public repository or browser code.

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
