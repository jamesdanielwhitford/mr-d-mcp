/**
 * Typed-address → lat/lon resolution via Google Places, so an agent can start from a street
 * address string instead of already knowing coordinates.
 *
 * Session 039 finding: Mr D does NOT run its own address search — the web app delegates autocomplete
 * entirely to Google Places API (New) (gRPC-web) and reverse-geocode to Google. Mr D's own
 * `GET /auto-address/?lat&lon` only needs coordinates. So to go from a typed address to something
 * Mr D understands, we resolve the address with Google Places first, then hand the coordinates to
 * set_delivery_address (menu.ts).
 *
 * This uses the standard Google Places REST endpoints (Text Search + Place Details) rather than the
 * gRPC-web transport the browser uses — same data, a clean server-to-server call. It needs a Google
 * Maps API key with Places enabled, supplied via GOOGLE_MAPS_API_KEY. (The browser exposes a public
 * client-side key; a server should use its own.) If no key is set, resolution is unavailable and the
 * caller is told to pass lat/lon directly instead.
 */
import { setDeliveryAddress } from "./menu.js";
import type { MrDAuth } from "../client.js";

const PLACES_TEXT_SEARCH = "https://places.googleapis.com/v1/places:searchText";

export class AddressResolveError extends Error {}

export interface ResolvedPlace {
  lat: number;
  lon: number;
  formattedAddress: string;
  placeId: string;
}

/** Resolve a free-text street address to coordinates via Google Places Text Search. */
export async function resolveAddress(
  query: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ResolvedPlace> {
  const key = env.GOOGLE_MAPS_API_KEY?.trim();
  if (!key) {
    throw new AddressResolveError(
      "Cannot resolve a typed address: GOOGLE_MAPS_API_KEY is not set. Either set a Google Maps " +
        "API key (Places enabled), or call set_delivery_address with lat/lon directly."
    );
  }
  const res = await fetch(PLACES_TEXT_SEARCH, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": key,
      // Field mask keeps the response (and billing) minimal — just what we need to get coordinates.
      "X-Goog-FieldMask": "places.id,places.formattedAddress,places.location",
    },
    body: JSON.stringify({ textQuery: query, maxResultCount: 1 }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new AddressResolveError(`Google Places returned ${res.status}: ${text.slice(0, 200)}`);
  }
  const json = JSON.parse(text) as {
    places?: Array<{
      id?: string;
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
    }>;
  };
  const place = json.places?.[0];
  const lat = place?.location?.latitude;
  const lon = place?.location?.longitude;
  if (place == null || lat == null || lon == null) {
    throw new AddressResolveError(`No place found for query: ${query}`);
  }
  return { lat, lon, formattedAddress: place.formattedAddress ?? query, placeId: place.id ?? "" };
}

/**
 * set_delivery_address by typed street address: resolve to coordinates via Google Places, then feed
 * those coordinates into Mr D's own /auto-address/ (the same path the lat/lon form uses). Returns
 * both the resolved place and the Mr D address block.
 */
export async function setDeliveryAddressByText(
  auth: MrDAuth,
  query: string,
  env: NodeJS.ProcessEnv = process.env
) {
  const place = await resolveAddress(query, env);
  const mrdAddress = await setDeliveryAddress(auth, place.lat, place.lon);
  return { resolved: place, mrdAddress };
}
