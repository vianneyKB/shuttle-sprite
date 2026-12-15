import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/context/AuthContext";
import type { RouteStop, ShuttleRoute } from "@/types";
import type { Json } from "@/integrations/supabase/types";

export type DbRoute = {
  id: string;
  operator_id: string;
  name: string;
  description: string | null;
  operating_hours: string | null;
  geometry: GeoJSON.LineString;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type DbRouteStop = {
  id: string;
  route_id: string;
  name: string;
  description: string | null;
  stop_order: number;
  lat: number;
  lng: number;
};

const mapStop = (s: DbRouteStop): RouteStop => ({
  id: s.id,
  routeId: s.route_id,
  name: s.name,
  description: s.description ?? undefined,
  stopOrder: s.stop_order,
  lat: Number(s.lat),
  lng: Number(s.lng),
});

/**
 * Group every stop by the route it belongs to, so each route is handed its own
 * array instead of `mapRoute` filtering the whole set once per route — one pass
 * over the stops rather than routes × stops comparisons.
 */
export const groupStopsByRoute = (stops: DbRouteStop[]): Map<string, DbRouteStop[]> => {
  const byRoute = new Map<string, DbRouteStop[]>();
  for (const s of stops) {
    const existing = byRoute.get(s.route_id);
    if (existing) existing.push(s);
    else byRoute.set(s.route_id, [s]);
  }
  return byRoute;
};

/** `stops` must be only this route's stops — see `groupStopsByRoute`. */
export const mapRoute = (r: DbRoute, stops: DbRouteStop[]): ShuttleRoute => ({
  id: r.id,
  operatorId: r.operator_id,
  name: r.name,
  description: r.description ?? undefined,
  operatingHours: r.operating_hours ?? undefined,
  geometry: r.geometry ?? { type: "LineString", coordinates: [] },
  isActive: r.is_active,
  stops: stops
    .slice()
    .sort((a, b) => a.stop_order - b.stop_order)
    .map(mapStop),
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

const fetchRoutesWithStops = async (routes: DbRoute[]): Promise<ShuttleRoute[]> => {
  if (routes.length === 0) return [];
  const ids = routes.map((r) => r.id);
  const { data: stops, error } = await supabase
    .from("route_stops")
    .select("*")
    .in("route_id", ids);
  if (error) throw error;
  const byRoute = groupStopsByRoute((stops ?? []) as unknown as DbRouteStop[]);
  return routes.map((r) => mapRoute(r, byRoute.get(r.id) ?? []));
};

export const useShuttleRoutes = () =>
  useQuery({
    queryKey: ["shuttle_routes", "all"],
    queryFn: async (): Promise<ShuttleRoute[]> => {
      const { data, error } = await supabase
        .from("shuttle_routes")
        .select("*")
        .eq("is_active", true)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return fetchRoutesWithStops((data ?? []) as unknown as DbRoute[]);
    },
  });

export const useMyRoutes = () => {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["shuttle_routes", "mine", user?.id],
    enabled: !!user,
    queryFn: async (): Promise<ShuttleRoute[]> => {
      const { data, error } = await supabase
        .from("shuttle_routes")
        .select("*")
        .eq("operator_id", user!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return fetchRoutesWithStops((data ?? []) as unknown as DbRoute[]);
    },
  });
};

export type RouteInput = {
  name: string;
  description?: string;
  operatingHours?: string;
  isActive?: boolean;
  geometry?: GeoJSON.LineString;
};

export type RouteStopInput = {
  name: string;
  description?: string;
  lat: number;
  lng: number;
};

/** Domain input → `shuttle_routes` row. A route is visible to passengers unless told otherwise. */
export const buildRoutePayload = (operatorId: string, input: RouteInput) => ({
  operator_id: operatorId,
  name: input.name,
  description: input.description ?? null,
  operating_hours: input.operatingHours ?? null,
  is_active: input.isActive ?? true,
  geometry: (input.geometry ?? { type: "LineString", coordinates: [] }) as unknown as Json,
});

export const useUpsertRoute = () => {
  const qc = useQueryClient();
  const { user } = useAuth();
  return useMutation({
    mutationFn: async ({ id, input }: { id?: string; input: RouteInput }) => {
      if (!user) throw new Error("Not authenticated");
      const payload = buildRoutePayload(user.id, input);
      if (id) {
        const { error } = await supabase
          .from("shuttle_routes")
          .update(payload)
          .eq("id", id);
        if (error) throw error;
        return id;
      }
      const { data, error } = await supabase
        .from("shuttle_routes")
        .insert(payload)
        .select("id")
        .single();
      if (error) throw error;
      return data.id as string;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shuttle_routes"] }),
  });
};

export const useSaveRouteStops = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      routeId,
      stops,
    }: {
      routeId: string;
      stops: RouteStopInput[];
    }): Promise<RouteStop[]> => {
      // One RPC = one transaction: stops are replaced and the route's
      // LineString rebuilt together, or nothing changes.
      const { data, error } = await supabase.rpc("save_route_stops", {
        _route_id: routeId,
        _stops: stops.map((s) => ({
          name: s.name,
          description: s.description ?? null,
          lat: s.lat,
          lng: s.lng,
        })),
      });
      if (error) throw error;
      return ((data ?? []) as unknown as DbRouteStop[]).map(mapStop);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shuttle_routes"] }),
  });
};

/**
 * Show or hide a route on the passenger map. Only `is_active` is written, so the
 * route's stops and rebuilt LineString are untouched; RLS (`shuttle_routes_update`)
 * keeps an operator to their own routes.
 */
export const useSetRouteActive = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, isActive }: { id: string; isActive: boolean }) => {
      const { error } = await supabase
        .from("shuttle_routes")
        .update({ is_active: isActive })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shuttle_routes"] }),
  });
};

export const useDeleteRoute = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("shuttle_routes").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shuttle_routes"] }),
  });
};
