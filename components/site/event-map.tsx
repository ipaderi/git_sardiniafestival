"use client";

import { dictionary } from "@/lib/dictionary";
import publicIt from "@/messages/it/public.json";
import publicEn from "@/messages/en/public.json";

import { useEffect, useRef } from "react";
import type { LatLngExpression, Map as LeafletMap } from "leaflet";

export type EventMapMarker = {
  id: string;
  title: string;
  place: string;
  href: string;
  latitude: number;
  longitude: number;
  kind?: "event" | "poi";
  startsAt?: number;
  ongoing?: boolean;
  approximate?: boolean;
};

type Props = {
  markers: EventMapMarker[];
  center?: [number, number];
  zoom?: number;
  className?: string;
  locale?: string;
};

const SARDINIA_CENTER: [number, number] = [40.08, 9.0];

export function EventMap({ markers, center, zoom = 7.6, className = "", locale = "it" }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);

  useEffect(() => {
    let cancelled = false;
    let resizeObserver: ResizeObserver | undefined;

    async function mountMap() {
      if (!containerRef.current) return;
      const L = await import("leaflet");
      if (cancelled || !containerRef.current) return;

      const map = L.map(containerRef.current, { scrollWheelZoom: false, zoomControl: false });
      mapRef.current = map;
      L.control.zoom({ position: "bottomright" }).addTo(map);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      }).addTo(map);

      const pointIcon = L.divIcon({
        className: "sf-map-marker",
        html: '<span class="sf-map-marker__dot"></span>',
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });

      // Several events can share a venue or a municipality centre. Group them so
      // every link remains reachable instead of stacking markers on top of one another.
      const groups = new Map<string, EventMapMarker[]>();
      for (const point of markers) {
        if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) continue;
        const key = `${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}`;
        const existing = groups.get(key);
        if (existing) existing.push(point);
        else groups.set(key, [point]);
      }
      const locations = [...groups.values()];
      for (const group of locations) {
        const marker = L.marker([group[0].latitude, group[0].longitude], {
          icon: pointIcon,
          title: group.length === 1 ? group[0].title : `${group.length} ${dictionary(locale, publicIt, publicEn).placesAndEvents}`,
        }).addTo(map);
        const popup = document.createElement("div");
        popup.className = "sf-map-popup";
        group.sort((a,b) => (a.startsAt ?? Infinity) - (b.startsAt ?? Infinity));
        const more = document.createElement("button");
        more.type = "button";
        more.className = "mt-3 cursor-pointer text-sm font-bold text-sea";
        more.textContent = locale === "en" ? "Show more" : "Mostra altro";
        let count = 0;
        const showMore = () => {
          more.remove();
          for (const point of group.slice(count, count + 3)) {
            const index = count++;
            const item = document.createElement("div");
            item.style.display = "grid";
            item.style.gap = "4px";
            if (index) item.style.marginTop = "12px";
            const kind = document.createElement("span");
            kind.className = "sf-map-popup__eyebrow";
            kind.textContent = point.kind === "poi" ? (dictionary(locale, publicIt, publicEn).pointOfInterest) : (dictionary(locale, publicIt, publicEn).event);
            if (point.startsAt !== undefined) {
              const when = new Date(point.startsAt).toLocaleString(locale, {
                timeZone: "Europe/Rome", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
              });
              kind.textContent = point.ongoing ? (locale === "en" ? "Ongoing" : "In corso") + " · " + when : when;
            }
            const link = document.createElement("a");
            link.className = "sf-map-popup__title";
            link.href = point.href;
            link.textContent = point.title;
            const place = document.createElement("span");
            place.className = "sf-map-popup__place";
            place.textContent = [point.place, point.approximate ? (dictionary(locale, publicIt, publicEn).approximateLocationTownCentre) : ""].filter(Boolean).join(" · ");
            item.append(kind, link, place);
            popup.append(item);
          }
          if (count < group.length) popup.append(more);
        };
        more.onclick = () => {
          const offset = popup.scrollTop;
          showMore();
          marker.getPopup()?.update();
          popup.scrollTop = offset;
        };
        popup.style.maxHeight = "min(260px, 42vh)";
        popup.style.overflowY = "auto";
        showMore();
        marker.bindPopup(popup);
      }

      const chosenCenter: LatLngExpression = center ?? SARDINIA_CENTER;
      if (center) {
        map.setView(chosenCenter, zoom);
      } else if (locations.length > 1) {
        const bounds = L.latLngBounds(locations.map(([point]) => [point.latitude, point.longitude] as [number, number]));
        map.fitBounds(bounds, { padding: [36, 36], maxZoom: 10 });
      } else if (locations.length === 1) {
        map.setView([locations[0][0].latitude, locations[0][0].longitude], 9);
      } else {
        map.setView(chosenCenter, zoom);
      }

      resizeObserver = new ResizeObserver(() => map.invalidateSize());
      resizeObserver.observe(containerRef.current);
    }

    void mountMap();
    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [markers, center, zoom, locale]);

  return <div ref={containerRef} role="application" aria-label={dictionary(locale, publicIt, publicEn).eventMapAriaLabel} className={`event-map ${className}`} />;
}
