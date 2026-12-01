import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  APIProvider,
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMap,
  Pin,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import {
  Compass,
  Crosshair,
  Loader2,
  MapPin,
  Maximize2,
  Network,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import type { MapData, MapLocationCategory, MapLocationPin } from '../types/linkdraw';
import { makeSafeId } from '../lib/firestoreSync';

const PIN_COLORS = [
  { label: 'Crimson', value: '#ef4444' },
  { label: 'Blue', value: '#2563eb' },
  { label: 'Teal', value: '#0d9488' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Violet', value: '#7c3aed' },
  { label: 'Slate', value: '#334155' },
];

const CATEGORIES: MapLocationCategory[] = ['Custom', 'HQ', 'Site', 'Meeting', 'Incident', 'Target'];

function isGmpQuotaError(err: unknown): boolean {
  if (!err) return false;
  const msg =
    typeof err === 'string'
      ? err
      : err instanceof Error
      ? err.message
      : JSON.stringify(err);
  return (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('OVER_QUERY_LIMIT') ||
    msg.includes('OverQuotaMapError') ||
    msg.includes('QuotaExceededError') ||
    msg.includes('429')
  );
}

interface PlacesSearchBarProps {
  onSelectPlace: (place: google.maps.places.Place) => void;
  onNotify?: (msg: string) => void;
}

const PlacesSearchBar: React.FC<PlacesSearchBarProps> = ({ onSelectPlace, onNotify }) => {
  const placesLib = useMapsLibrary('places');
  const sessionTokenRef = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<google.maps.places.AutocompleteSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const resetSession = useCallback(() => {
    sessionTokenRef.current = null;
    setSuggestions([]);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!placesLib || !trimmed) {
      setSuggestions([]);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        setIsLoading(true);
        if (!sessionTokenRef.current) {
          sessionTokenRef.current = new placesLib.AutocompleteSessionToken();
        }
        const res = await placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input: trimmed,
          sessionToken: sessionTokenRef.current,
        });
        if (!cancelled) {
          setSuggestions(res.suggestions ?? []);
        }
      } catch (err) {
        if (isGmpQuotaError(err)) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
        if (!cancelled) {
          setSuggestions([]);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }, 240);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [placesLib, query]);

  const handleChooseSuggestion = async (
    suggestion: google.maps.places.AutocompleteSuggestion
  ) => {
    if (!placesLib || !suggestion.placePrediction) return;
    try {
      setIsLoading(true);
      const place = suggestion.placePrediction.toPlace();
      await place.fetchFields({
        fields: ['displayName', 'formattedAddress', 'location', 'viewport', 'id'],
      });
      setQuery('');
      resetSession();
      onSelectPlace(place);
    } catch (err) {
      if (isGmpQuotaError(err)) {
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      }
      onNotify?.(
        err instanceof Error ? err.message : 'Unable to retrieve place details from Google Maps.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="relative flex-1 min-w-[200px]">
      <div className="relative flex items-center">
        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search places or addresses (Google Places)..."
          className="w-full pl-8 pr-7 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
        />
        {isLoading && (
          <Loader2 className="w-3.5 h-3.5 text-teal-600 animate-spin absolute right-2.5" />
        )}
      </div>

      {suggestions.length > 0 && (
        <ul className="absolute left-0 right-0 top-full mt-1 z-30 max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl divide-y divide-slate-100 dark:divide-slate-800">
          {suggestions.map((sug, idx) => (
            <li key={idx}>
              <button
                type="button"
                onClick={() => void handleChooseSuggestion(sug)}
                className="w-full text-left px-3 py-2 text-xs hover:bg-teal-50 dark:hover:bg-teal-950/40 flex items-start gap-2"
              >
                <MapPin className="w-3.5 h-3.5 text-teal-600 mt-0.5 shrink-0" />
                <span className="truncate">{sug.placePrediction?.text?.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

interface MapViewportCommand {
  ts: number;
  center?: { lat: number; lng: number };
  zoom?: number;
  boundsLocations?: MapLocationPin[];
}

const MapCameraController: React.FC<{ command: MapViewportCommand | null }> = ({ command }) => {
  const map = useMap();
  const lastTsRef = useRef<number>(0);

  useEffect(() => {
    if (!map || !command || command.ts === lastTsRef.current) return;
    lastTsRef.current = command.ts;

    if (command.boundsLocations && command.boundsLocations.length > 1) {
      const bounds = new google.maps.LatLngBounds();
      for (const loc of command.boundsLocations) {
        bounds.extend({ lat: loc.lat, lng: loc.lng });
      }
      map.fitBounds(bounds, 48);
      return;
    }

    if (command.center) {
      map.panTo(command.center);
    }
    if (command.zoom !== undefined) {
      map.setZoom(command.zoom);
    }
  }, [map, command]);

  return null;
};

interface GoogleMapLocationsViewProps {
  title: string;
  onChangeTitle: (next: string) => void;
  mapData: MapData;
  onChangeMapData: (next: MapData) => void;
  cardWidth: number;
  cardHeight: number;
  onChangeCardSize: (w: number, h: number) => void;
  onSpawnLocationsAsNodes?: (locations: MapLocationPin[]) => void;
  onNotify?: (msg: string) => void;
}

export const GoogleMapLocationsView: React.FC<GoogleMapLocationsViewProps> = ({
  title,
  onChangeTitle,
  mapData,
  onChangeMapData,
  cardWidth,
  cardHeight,
  onChangeCardSize,
  onSpawnLocationsAsNodes,
  onNotify,
}) => {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
  const [selectedPinId, setSelectedPinId] = useState<string | null>(
    mapData.locations[0]?.id ?? null
  );
  const [clickToDrop, setClickToDrop] = useState(true);
  const [manualLat, setManualLat] = useState('');
  const [manualLng, setManualLng] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [viewportCmd, setViewportCmd] = useState<MapViewportCommand | null>(null);
  const markerMapRef = useRef<globalThis.Map<string, google.maps.marker.AdvancedMarkerElement>>(
    new globalThis.Map()
  );
  const mapDataRef = useRef(mapData);
  mapDataRef.current = mapData;

  const selectedPin = useMemo(
    () => mapData.locations.find((l) => l.id === selectedPinId) ?? null,
    [mapData.locations, selectedPinId]
  );

  const registerMarkerRef = useCallback(
    (id: string) => (marker: google.maps.marker.AdvancedMarkerElement | null) => {
      if (marker) {
        markerMapRef.current.set(id, marker);
      } else {
        markerMapRef.current.delete(id);
      }
    },
    []
  );

  const addPinAndSelect = useCallback(
    (pin: MapLocationPin, targetZoom?: number) => {
      const curr = mapDataRef.current;
      const next: MapData = {
        ...curr,
        center: { lat: pin.lat, lng: pin.lng },
        zoom: targetZoom ?? Math.max(curr.zoom || 11, 13),
        locations: [...curr.locations, pin],
      };
      onChangeMapData(next);
      setSelectedPinId(pin.id);
      setViewportCmd({
        ts: Date.now(),
        center: { lat: pin.lat, lng: pin.lng },
        zoom: targetZoom ?? Math.max(curr.zoom || 11, 13),
      });
    },
    [onChangeMapData]
  );

  const handlePlaceSelect = useCallback(
    (place: google.maps.places.Place) => {
      const loc = place.location;
      if (!loc) {
        onNotify?.('Selected place did not include coordinates.');
        return;
      }
      const lat = typeof loc.lat === 'function' ? loc.lat() : Number(loc.lat);
      const lng = typeof loc.lng === 'function' ? loc.lng() : Number(loc.lng);
      const pin: MapLocationPin = {
        id: makeSafeId('loc'),
        label: place.displayName || place.formattedAddress || 'Pinned Place',
        lat: Math.round(lat * 1e6) / 1e6,
        lng: Math.round(lng * 1e6) / 1e6,
        ...(place.formattedAddress ? { address: place.formattedAddress } : {}),
        ...(place.id ? { placeId: place.id } : {}),
        category: 'Site',
        color: '#ef4444',
      };
      addPinAndSelect(pin, 14);
      onNotify?.(`Added location "${pin.label}" to map.`);
    },
    [addPinAndSelect, onNotify]
  );

  const handleAddManualCoords = (e: React.FormEvent) => {
    e.preventDefault();
    const lat = Number(manualLat.trim());
    const lng = Number(manualLng.trim());
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -85 || lat > 85 || lng < -180 || lng > 180) {
      onNotify?.('Enter valid coordinates (Lat -85..85, Lng -180..180).');
      return;
    }
    const pin: MapLocationPin = {
      id: makeSafeId('loc'),
      label: manualLabel.trim() || `Pin (${lat.toFixed(3)}, ${lng.toFixed(3)})`,
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      category: 'Custom',
      color: '#2563eb',
    };
    addPinAndSelect(pin, 13);
    setManualLat('');
    setManualLng('');
    setManualLabel('');
  };

  const updateSelectedPin = (updates: Partial<MapLocationPin>) => {
    if (!selectedPinId) return;
    onChangeMapData({
      ...mapData,
      locations: mapData.locations.map((loc) =>
        loc.id === selectedPinId ? { ...loc, ...updates } : loc
      ),
    });
  };

  const removePin = (id: string) => {
    const remaining = mapData.locations.filter((loc) => loc.id !== id);
    onChangeMapData({ ...mapData, locations: remaining });
    if (selectedPinId === id) {
      setSelectedPinId(remaining[0]?.id ?? null);
    }
  };

  return (
    <div className="space-y-3">
      {/* Header Row: Title, Card Size, Map Type & Spawn */}
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
        <div className="sm:col-span-5">
          <label className="block text-xs font-medium mb-1">Map Title</label>
          <input
            type="text"
            value={title}
            onChange={(e) => onChangeTitle(e.target.value)}
            placeholder="Operations Map"
            className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          />
        </div>
        <div className="sm:col-span-3">
          <label className="block text-xs font-medium mb-1">Map Style</label>
          <select
            value={mapData.mapType || 'roadmap'}
            onChange={(e) =>
              onChangeMapData({
                ...mapData,
                mapType: e.target.value as MapData['mapType'],
              })
            }
            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          >
            <option value="roadmap">Roadmap</option>
            <option value="satellite">Satellite</option>
            <option value="hybrid">Hybrid</option>
            <option value="terrain">Terrain</option>
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium mb-1">Card Size</label>
          <select
            value={`${cardWidth}x${cardHeight}`}
            onChange={(e) => {
              const [nw, nh] = e.target.value.split('x').map(Number);
              if (nw && nh) onChangeCardSize(nw, nh);
            }}
            className="w-full px-2 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          >
            <option value="280x200">Card (280×200)</option>
            <option value="340x240">Large (340×240)</option>
            <option value="420x280">Wide (420×280)</option>
            <option value={`${cardWidth}x${cardHeight}`}>
              Current ({Math.round(cardWidth)}×{Math.round(cardHeight)})
            </option>
          </select>
        </div>
        <div className="sm:col-span-2 flex justify-end">
          {onSpawnLocationsAsNodes && mapData.locations.length > 0 && (
            <button
              type="button"
              onClick={() => onSpawnLocationsAsNodes(mapData.locations)}
              title="Spawn pinned locations onto canvas as linked nodes"
              className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40 whitespace-nowrap"
            >
              <Network className="w-3.5 h-3.5" />
              <span>Spawn Pins</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Split: Live Google Map + Locations Manager */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
        {/* Left: Google Map + Search Controls */}
        <div className="lg:col-span-7 flex flex-col gap-2">
          {!apiKey ? (
            <div className="h-[360px] rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-5 flex flex-col items-center justify-center text-center gap-2">
              <Compass className="w-8 h-8 text-amber-600" />
              <p className="text-sm font-semibold">Google Maps API Key Not Loaded Yet</p>
              <p className="text-xs text-slate-600 dark:text-slate-300 max-w-md">
                Configure <code className="font-mono">VITE_GOOGLE_MAPS_API_KEY</code> in your AI Studio Secrets or restart the server, then reopen this Map Studio. You can still manage coordinate pins on the right panel.
              </p>
            </div>
          ) : (
            <APIProvider apiKey={apiKey}>
              <div className="flex flex-wrap items-center gap-2">
                <PlacesSearchBar onSelectPlace={handlePlaceSelect} onNotify={onNotify} />
                <button
                  type="button"
                  onClick={() => setClickToDrop((v) => !v)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 ${
                    clickToDrop
                      ? 'bg-teal-600 border-teal-600 text-white'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                  title="When active, clicking anywhere on the map drops a new location pin"
                >
                  <Crosshair className="w-3.5 h-3.5" />
                  <span>{clickToDrop ? 'Click Map: Drop Pin' : 'Click Map: Pan Only'}</span>
                </button>
                {mapData.locations.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (mapData.locations.length === 1) {
                        setViewportCmd({
                          ts: Date.now(),
                          center: { lat: mapData.locations[0].lat, lng: mapData.locations[0].lng },
                          zoom: 13,
                        });
                      } else {
                        setViewportCmd({
                          ts: Date.now(),
                          boundsLocations: mapData.locations,
                        });
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                    title="Zoom map to fit all pinned locations"
                  >
                    <Maximize2 className="w-3.5 h-3.5" />
                    <span>Fit Pins</span>
                  </button>
                )}
              </div>

              <div className="h-[340px] sm:h-[370px] w-full rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 relative">
                <GoogleMap
                  mapId="DEMO_MAP_ID"
                  defaultCenter={mapData.center}
                  defaultZoom={mapData.zoom || 11}
                  mapTypeId={mapData.mapType || 'roadmap'}
                  gestureHandling="greedy"
                  internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
                  onCameraChanged={(ev) => {
                    const c = ev.detail.center;
                    const z = ev.detail.zoom;
                    if (Number.isFinite(c?.lat) && Number.isFinite(c?.lng) && Number.isFinite(z)) {
                      onChangeMapData({
                        ...mapDataRef.current,
                        center: {
                          lat: Math.round(c.lat * 1e6) / 1e6,
                          lng: Math.round(c.lng * 1e6) / 1e6,
                        },
                        zoom: Math.round(z * 10) / 10,
                      });
                    }
                  }}
                  onClick={(ev) => {
                    if (!clickToDrop || !ev.detail?.latLng) return;
                    const { lat, lng } = ev.detail.latLng;
                    const pin: MapLocationPin = {
                      id: makeSafeId('loc'),
                      label: `Location ${mapDataRef.current.locations.length + 1}`,
                      lat: Math.round(lat * 1e6) / 1e6,
                      lng: Math.round(lng * 1e6) / 1e6,
                      category: 'Custom',
                      color: '#ef4444',
                    };
                    addPinAndSelect(pin, mapDataRef.current.zoom);
                  }}
                >
                  <MapCameraController command={viewportCmd} />

                  {mapData.locations.map((loc) => (
                    <AdvancedMarker
                      key={loc.id}
                      ref={registerMarkerRef(loc.id)}
                      position={{ lat: loc.lat, lng: loc.lng }}
                      title={loc.label}
                      onClick={() => setSelectedPinId(loc.id)}
                    >
                      <Pin
                        background={loc.color || '#ef4444'}
                        borderColor="#0f172a"
                        glyphColor="#ffffff"
                      />
                    </AdvancedMarker>
                  ))}

                  {selectedPin && markerMapRef.current.get(selectedPin.id) && (
                    <InfoWindow
                      anchor={markerMapRef.current.get(selectedPin.id)}
                      onCloseClick={() => setSelectedPinId(null)}
                    >
                      <div className="text-slate-900 max-w-[220px] space-y-1 p-0.5">
                        <div className="font-semibold text-xs leading-snug">{selectedPin.label}</div>
                        {selectedPin.category && (
                          <span className="inline-block px-1.5 py-0.5 rounded bg-slate-100 text-[10px] font-medium text-slate-700">
                            {selectedPin.category}
                          </span>
                        )}
                        {selectedPin.address && (
                          <p className="text-[11px] text-slate-600 leading-snug">{selectedPin.address}</p>
                        )}
                        <p className="text-[10px] font-mono text-slate-500">
                          {selectedPin.lat.toFixed(5)}, {selectedPin.lng.toFixed(5)}
                        </p>
                        {selectedPin.notes && (
                          <p className="text-[11px] text-slate-700 border-t border-slate-200 pt-1">
                            {selectedPin.notes}
                          </p>
                        )}
                      </div>
                    </InfoWindow>
                  )}
                </GoogleMap>
              </div>
            </APIProvider>
          )}
        </div>

        {/* Right: Locations List + Selected Pin Editor + Manual Lat/Lng */}
        <div className="lg:col-span-5 flex flex-col gap-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
            <div>
              <h3 className="text-xs font-semibold">Pinned Locations ({mapData.locations.length})</h3>
              <p className="text-[11px] text-slate-500">
                Search Google Places, click on the map, or enter coordinates
              </p>
            </div>
          </div>

          {/* Quick Add Exact Coordinates */}
          <form onSubmit={handleAddManualCoords} className="grid grid-cols-12 gap-1.5">
            <input
              type="text"
              value={manualLabel}
              onChange={(e) => setManualLabel(e.target.value)}
              placeholder="Label"
              className="col-span-4 px-2 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
            <input
              type="text"
              value={manualLat}
              onChange={(e) => setManualLat(e.target.value)}
              placeholder="Lat"
              className="col-span-3 px-2 py-1 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
            <input
              type="text"
              value={manualLng}
              onChange={(e) => setManualLng(e.target.value)}
              placeholder="Lng"
              className="col-span-3 px-2 py-1 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
            <button
              type="submit"
              title="Add coordinate pin"
              className="col-span-2 inline-flex items-center justify-center rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </form>

          {/* Locations List */}
          <div className="max-h-[145px] overflow-y-auto space-y-1 pr-0.5">
            {mapData.locations.length === 0 ? (
              <div className="py-5 text-center text-xs text-slate-400">
                No locations pinned yet. Search or click on the map to add one.
              </div>
            ) : (
              mapData.locations.map((loc, idx) => {
                const active = loc.id === selectedPinId;
                return (
                  <div
                    key={loc.id}
                    onClick={() => {
                      setSelectedPinId(loc.id);
                      setViewportCmd({
                        ts: Date.now(),
                        center: { lat: loc.lat, lng: loc.lng },
                        zoom: Math.max(mapData.zoom || 11, 13),
                      });
                    }}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border cursor-pointer text-xs transition-colors ${
                      active
                        ? 'border-teal-600 bg-teal-50/70 dark:bg-teal-950/40'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-5 h-5 rounded-full text-[10px] font-bold text-white flex items-center justify-center shrink-0"
                        style={{ backgroundColor: loc.color || '#ef4444' }}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{loc.label}</div>
                        <div className="text-[10px] text-slate-500 font-mono truncate">
                          {loc.lat.toFixed(4)}, {loc.lng.toFixed(4)}
                          {loc.category ? ` · ${loc.category}` : ''}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        removePin(loc.id);
                      }}
                      className="p-1 text-slate-400 hover:text-red-500 shrink-0"
                      title="Delete location"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Selected Pin Details Editor */}
          {selectedPin && (
            <div className="space-y-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Edit Selected Pin
                </span>
                <span className="text-[10px] font-mono text-slate-400">
                  {selectedPin.lat.toFixed(4)}, {selectedPin.lng.toFixed(4)}
                </span>
              </div>
              <input
                type="text"
                value={selectedPin.label}
                onChange={(e) => updateSelectedPin({ label: e.target.value })}
                placeholder="Location Label"
                className="w-full px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  value={selectedPin.category || 'Custom'}
                  onChange={(e) => updateSelectedPin({ category: e.target.value })}
                  className="px-2 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  value={selectedPin.date || ''}
                  onChange={(e) => updateSelectedPin({ date: e.target.value })}
                  className="px-2 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <input
                type="text"
                value={selectedPin.notes || ''}
                onChange={(e) => updateSelectedPin({ notes: e.target.value })}
                placeholder="Location notes..."
                className="w-full px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
              <div className="flex items-center gap-1.5 pt-0.5">
                {PIN_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => updateSelectedPin({ color: c.value })}
                    title={c.label}
                    className={`w-4 h-4 rounded-full border ${
                      (selectedPin.color || '#ef4444') === c.value
                        ? 'ring-2 ring-offset-1 ring-slate-900 dark:ring-white border-white'
                        : 'border-black/10'
                    }`}
                    style={{ backgroundColor: c.value }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
