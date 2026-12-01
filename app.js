/* CICAN BUS RADAR
   Front-end map shell. Live feed activation is intentionally gated until
   the NTA v2 endpoint/response format has been verified and the Worker deployed.
*/
const API_BASE = "https://cican-bus-radar-api.george-cican.workers.dev";
const DUBLIN = [53.3498, -6.2603];

const map = L.map("map", { zoomControl: true }).setView(DUBLIN, 12);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
}).addTo(map);

const busLayer = L.layerGroup().addTo(map);
const busMarkers = new Map();
let allVehicles = [];
let activeFilter = "all";
let searchTerm = "";
let lastFetchAt = 0;

const $ = (id) => document.getElementById(id);
const connectionLabel = $("connection-label");
const feedState = $("feed-state");

function setConnection(state, message) {
  connectionLabel.textContent = message;
  feedState.textContent = message;
  const dot = document.querySelector(".status-dot");
  dot.style.background = state === "online" ? "var(--cyan)" : "var(--amber)";
}

function vehicleMatches(vehicle) {
  const operator = String(vehicle.operator || "").toLowerCase();
  const haystack = [vehicle.route, vehicle.destination, vehicle.id, vehicle.operator]
    .join(" ").toLowerCase();
  const filterMatch = activeFilter === "all" ||
    (activeFilter === "dublin" && operator.includes("dublin")) ||
    (activeFilter === "goahead" && operator.includes("go-ahead")) ||
    (activeFilter === "bus-eireann" && operator.includes("bus éireann"));
  return filterMatch && haystack.includes(searchTerm);
}

function renderVehicles() {
  busLayer.clearLayers();
  busMarkers.clear();
  const visible = allVehicles.filter(vehicleMatches);
  $("bus-count").textContent = allVehicles.length ? String(visible.length) : "—";
  $("bus-count-note").textContent = allVehicles.length ? "Vehicles matching current filters" : "Waiting for verified live feed";

  if (!visible.length) {
    $("vehicle-list").innerHTML = '<div class="empty-state"><span class="empty-icon">⌁</span><strong>Live buses will appear here</strong><p>No verified vehicle positions are connected yet. We will show actual vehicles only after the NTA feed is confirmed.</p></div>';
    return;
  }

  $("vehicle-list").innerHTML = "";
  for (const vehicle of visible) {
    if (Number.isFinite(vehicle.lat) && Number.isFinite(vehicle.lon)) {
      const marker = L.circleMarker([vehicle.lat, vehicle.lon], {
        radius: 7, color: "#b6fff2", weight: 2, fillColor: "#42d8c0", fillOpacity: .95
      }).bindPopup('<strong>' + escapeHtml(vehicle.route || "Bus") + '</strong><br>' +
        escapeHtml(vehicle.destination || "Destination unavailable") + '<br>' +
        escapeHtml(vehicle.operator || "Operator unavailable"));
      marker.addTo(busLayer);
      busMarkers.set(vehicle.id, marker);
    }
    const row = document.createElement("div");
    row.className = "vehicle-row";
    row.innerHTML = '<div class="vehicle-main"><strong>' + escapeHtml(vehicle.route || "Service") +
      ' · ' + escapeHtml(vehicle.destination || "Destination unavailable") +
      '</strong><small>' + escapeHtml(vehicle.operator || "Operator unavailable") +
      ' · Vehicle ' + escapeHtml(vehicle.id || "unknown") +
      '</small></div><div class="vehicle-meta">ON MAP<small>Position supplied by feed</small></div>';
    row.addEventListener("click", () => {
      if (Number.isFinite(vehicle.lat) && Number.isFinite(vehicle.lon)) {
        map.setView([vehicle.lat, vehicle.lon], 16);
        const marker = busMarkers.get(vehicle.id);
        if (marker) marker.openPopup();
      }
    });
    $("vehicle-list").appendChild(row);
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

// This parser will be connected to the confirmed NTA JSON response schema.
// It deliberately does not guess protobuf field mappings.
function normaliseVehicleFeed(payload) {
  if (Array.isArray(payload.vehicles)) return payload.vehicles;
  if (Array.isArray(payload.data)) return payload.data;
  throw new Error("Unrecognised NTA vehicle feed format");
}

async function refreshVehicles() {
  const now = Date.now();
  if (now - lastFetchAt < 60000) {
    setConnection("waiting", "NTA refresh limit");
    return;
  }
  lastFetchAt = now;
  try {
    const response = await fetch(API_BASE + "/api/vehicles", {
      headers: { "Accept": "application/json" }
    });
    if (!response.ok) throw new Error("Worker returned HTTP " + response.status);
    const payload = await response.json();
    allVehicles = normaliseVehicleFeed(payload);
    $("last-update").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    $("update-note").textContent = "Feed response received";
    setConnection("online", "FEED CONNECTED");
    renderVehicles();
  } catch (error) {
    setConnection("waiting", "AWAITING NTA CONNECTION");
    $("update-note").textContent = "Live feed not yet configured";
    console.info("CICAN BUS RADAR feed is not active yet:", error.message);
  }
}

document.querySelectorAll(".filter").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".filter").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    activeFilter = button.dataset.filter;
    renderVehicles();
  });
});

$("search").addEventListener("input", (event) => {
  searchTerm = event.target.value.trim().toLowerCase();
  renderVehicles();
});

$("locate").addEventListener("click", () => {
  if (!navigator.geolocation) {
    alert("Location is not available in this browser.");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (position) => map.setView([position.coords.latitude, position.coords.longitude], 15),
    () => alert("We could not access your location. Check your browser permission.")
  );
});

setConnection("waiting", "AWAITING NTA CONNECTION");
renderVehicles();
// Deliberately no automatic NTA polling until the real feed schema and quota-safe
// caching layer are verified and enabled.
