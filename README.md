# CICAN BUS RADAR

A mobile-first Dublin public transport map and vehicle information project.

## Project status

The first website interface is committed. It includes a Dublin map, search and operator filters, network summary cards, and a vehicle-feed panel.

**The live NTA feed is not connected yet.** The interface intentionally does not invent bus locations or arrival predictions. The API connection will be enabled only after the current NTA v2 endpoint, authentication header, response encoding, and fair-use behaviour are verified.

## Architecture

- **GitHub Pages:** public website files in this repository.
- **Cloudflare Worker:** private server-side gateway for the NTA API. The NTA subscription key must only be stored as a Cloudflare secret, never in this repository or browser JavaScript.
- **NTA GTFS Realtime:** real-time transport feed.
- **NTA static GTFS:** routes, stops, trips and timetable reference data.

GitHub Pages is static hosting; it cannot safely store or use the private NTA API key by itself. A separate server-side service remains necessary for authenticated live data.

## Local preview

Open index.html in a browser or serve this directory with any static web server. The Leaflet map uses OpenStreetMap tiles.

## Deployment

Enable GitHub Pages for this repository using Settings → Pages → Deploy from a branch → main → /(root). The expected site URL is:

https://cicangeorgealin.github.io/cican-bus-radar/

## NTA data and attribution

NTA GTFS data is provided under its published reuse conditions. Public-facing use must attribute the National Transport Authority, link to the source, and state that the data is provided as is and that NTA is not responsible for errors or inaccuracies.

Official resources:
- https://developer.nationaltransport.ie/
- https://developer.nationaltransport.ie/GTFS
- https://developer.nationaltransport.ie/usagepolicy

The current fair usage policy states that each issued token is restricted to one GTFS Realtime API request every 60 seconds. The application must cache and share feed responses so browser visitors do not each trigger a separate NTA request.

## Security

Never commit API keys, tokens, credentials, or .env files. Configure secrets only in the server-side hosting platform.