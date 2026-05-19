const form = document.getElementById("search-form");
const submitBtn = document.getElementById("submit-btn");
const statusPanel = document.getElementById("status-panel");
const statusMessage = document.getElementById("status-message");
const spinner = document.getElementById("spinner");
const stateSelect = document.getElementById("state-select");
const citySelect = document.getElementById("city-select");
const cityHint = document.getElementById("city-hint");

function setLoading(loading) {
  submitBtn.disabled = loading;
  stateSelect.disabled = loading;
  citySelect.disabled = loading || !stateSelect.value;
  statusPanel.classList.toggle("hidden", !loading);
  spinner.classList.toggle("hidden", !loading);
  if (loading) {
    statusMessage.textContent =
      "Searching Places and Place Details… If web enrichment is on, we also query Serper and Firecrawl per row (this can take several minutes).";
    statusMessage.classList.remove("error", "success");
  }
}

function showError(msg) {
  statusPanel.classList.remove("hidden");
  spinner.classList.add("hidden");
  statusMessage.textContent = msg;
  statusMessage.classList.add("error");
  statusMessage.classList.remove("success");
}

function showSuccess(msg) {
  statusPanel.classList.remove("hidden");
  spinner.classList.add("hidden");
  statusMessage.textContent = msg;
  statusMessage.classList.add("success");
  statusMessage.classList.remove("error");
}

function resetCitySelect(message) {
  citySelect.innerHTML = "";
  const opt = document.createElement("option");
  opt.value = "";
  opt.textContent = message;
  citySelect.appendChild(opt);
  citySelect.disabled = true;
  cityHint.textContent = "";
}

async function loadStates() {
  stateSelect.innerHTML = "";
  const loadingOpt = document.createElement("option");
  loadingOpt.value = "";
  loadingOpt.textContent = "Loading states…";
  stateSelect.appendChild(loadingOpt);
  stateSelect.disabled = true;

  try {
    const res = await fetch("/api/geo/us-states");
    if (!res.ok) throw new Error("Could not load states.");
    const data = await res.json();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select state…";
    stateSelect.innerHTML = "";
    stateSelect.appendChild(placeholder);

    for (const s of data.states) {
      const opt = document.createElement("option");
      opt.value = s.code;
      opt.textContent = `${s.name} (${s.code})`;
      stateSelect.appendChild(opt);
    }
    stateSelect.disabled = false;
    resetCitySelect("Select a state first");
  } catch (e) {
    stateSelect.innerHTML = "";
    const err = document.createElement("option");
    err.value = "";
    err.textContent = "Failed to load states — refresh the page";
    stateSelect.appendChild(err);
    showError(e instanceof Error ? e.message : "Failed to load geography data.");
  }
}

async function loadCitiesForState(stateCode) {
  if (!stateCode) {
    resetCitySelect("Select a state first");
    return;
  }

  citySelect.disabled = true;
  resetCitySelect("Loading cities…");
  cityHint.textContent = "";

  try {
    const res = await fetch(
      `/api/geo/us-cities/${encodeURIComponent(stateCode)}`
    );
    if (!res.ok) throw new Error("Could not load cities for this state.");
    const data = await res.json();

    citySelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select city…";
    citySelect.appendChild(placeholder);

    for (const name of data.cities) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      citySelect.appendChild(opt);
    }

    citySelect.disabled = false;
    cityHint.textContent = `${data.cities.length.toLocaleString()} cities`;
  } catch (e) {
    resetCitySelect("Error loading cities");
    showError(e instanceof Error ? e.message : "Failed to load cities.");
  }
}

stateSelect.addEventListener("change", () => {
  loadCitiesForState(stateSelect.value);
});

loadStates();

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(form);
  const enrichWebContacts = fd.get("enrichWebContacts") === "1";

  const body = {
    businessType: String(fd.get("businessType") ?? "").trim(),
    city: fd.get("city"),
    state: fd.get("state"),
    enrichWebContacts,
  };

  if (!body.businessType) {
    showError("Please enter a business type.");
    return;
  }

  if (!body.state || !body.city) {
    showError("Please select both state and city.");
    return;
  }

  setLoading(true);

  try {
    const res = await fetch("/api/export-no-website", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const ct = res.headers.get("Content-Type") || "";

    if (!res.ok) {
      if (ct.includes("application/json")) {
        const data = await res.json();
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      throw new Error(`Request failed (${res.status})`);
    }

    if (!ct.includes("spreadsheetml")) {
      const text = await res.text();
      throw new Error(text.slice(0, 200) || "Unexpected response");
    }

    const blob = await res.blob();
    const dispo = res.headers.get("Content-Disposition") || "";
    const match = /filename="([^"]+)"/.exec(dispo);
    const filename = match?.[1] || "no-website-export.xlsx";

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    showSuccess(`Download started: ${filename}`);
  } catch (err) {
    showError(err instanceof Error ? err.message : "Something went wrong.");
  } finally {
    submitBtn.disabled = false;
    stateSelect.disabled = false;
    citySelect.disabled = !stateSelect.value;
  }
});
