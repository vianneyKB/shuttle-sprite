import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { pageRange, takePage, type PageResult } from "@/lib/paging";
import type { AssignedVehicle, PassengerQueueGroup, PaymentMethod, RideFareAdjustment, RideRequest, RideRequestStatus } from "@/types";

export type DbRideRequest = {
  id: string;
  customer_id: string;
  route_id: string | null;
  origin_name: string;
  origin_lat: number;
  origin_lng: number;
  destination_name: string;
  destination_lat: number;
  destination_lng: number;
  passengers: number;
  payment_method: PaymentMethod;
  payment_status: string;
  status: RideRequestStatus;
  scheduled_at: string | null;
  notes: string | null;
  operator_id?: string | null;
  vehicle_id?: string | null;
  assigned_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  origin_stop_id?: string | null;
  destination_stop_id?: string | null;
  fare_per_seat?: number | null;
  currency?: string;
  subtotal?: number | null;
  tax_rate?: number;
  tax_amount?: number | null;
  total_price?: number | null;
  created_at: string;
  updated_at: string;
};

export const mapRideRequest = (r: DbRideRequest): RideRequest => ({
  id: r.id,
  customerId: r.customer_id,
  routeId: r.route_id ?? undefined,
  originName: r.origin_name,
  originLat: Number(r.origin_lat),
  originLng: Number(r.origin_lng),
  destinationName: r.destination_name,
  destinationLat: Number(r.destination_lat),
  destinationLng: Number(r.destination_lng),
  passengers: r.passengers,
  paymentMethod: r.payment_method,
  paymentStatus: r.payment_status as RideRequest["paymentStatus"],
  status: r.status,
  scheduledAt: r.scheduled_at ?? undefined,
  notes: r.notes ?? undefined,
  originStopId: r.origin_stop_id ?? undefined,
  destinationStopId: r.destination_stop_id ?? undefined,
  farePerSeat: r.fare_per_seat == null ? undefined : Number(r.fare_per_seat),
  currency: r.currency ?? "ZAR",
  subtotal: r.subtotal == null ? undefined : Number(r.subtotal),
  taxRate: Number(r.tax_rate ?? 0),
  taxAmount: r.tax_amount == null ? undefined : Number(r.tax_amount),
  totalPrice: r.total_price == null ? undefined : Number(r.total_price),
  operatorId: r.operator_id ?? undefined,
  vehicleId: r.vehicle_id ?? undefined,
  assignedAt: r.assigned_at ? new Date(r.assigned_at) : undefined,
  startedAt: r.started_at ? new Date(r.started_at) : undefined,
  completedAt: r.completed_at ? new Date(r.completed_at) : undefined,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

export type RideRequestInput = {
  routeId: string;
  originStopId: string;
  destinationStopId: string;
  passengers: number;
  paymentMethod: PaymentMethod;
  notes?: string;
  /** ISO instant for a ride booked for later; omit for "as soon as possible". */
  scheduledAt?: string;
};

export const useMyRideRequests = () => {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["ride_requests", "mine", user?.id],
    enabled: !!user,
    queryFn: async (): Promise<RideRequest[]> => {
      const { data, error } = await supabase
        .from("ride_requests")
        .select("*")
        .eq("customer_id", user!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return ((data ?? []) as unknown as DbRideRequest[]).map(mapRideRequest);
    },
  });
};

export type DbAssignedVehicle = {
  vehicle_id: string;
  make: string;
  model: string;
  year: number;
  capacity: number;
};

export const mapAssignedVehicle = (v: DbAssignedVehicle): AssignedVehicle => ({
  id: v.vehicle_id,
  make: v.make,
  model: v.model,
  year: Number(v.year),
  capacity: Number(v.capacity),
});

/**
 * The vehicles assigned to the passenger's own ride requests, keyed by id.
 * RLS on `vehicles` hides any vehicle the operator has marked unavailable,
 * so this goes through get_my_ride_vehicles() instead. The key sits under
 * ["ride_requests", ...] so the Realtime invalidation refreshes it too.
 */
export const useMyRideVehicles = () => {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["ride_requests", "vehicles", user?.id],
    enabled: !!user,
    queryFn: async (): Promise<Map<string, AssignedVehicle>> => {
      const { data, error } = await supabase.rpc("get_my_ride_vehicles");
      if (error) throw error;
      const rows = (data ?? []) as unknown as DbAssignedVehicle[];
      return new Map(rows.map((row) => [row.vehicle_id, mapAssignedVehicle(row)]));
    },
  });
};

/** Individual requests an operator can act on: waiting, confirmed, or under way. RLS scopes to their routes / their own. */
export const useOperatorRideRequests = () => {
  const { user, isOperator, isAdmin } = useAuth();
  return useQuery({
    queryKey: ["ride_requests", "operator", user?.id],
    enabled: !!user && (isOperator || isAdmin),
    queryFn: async (): Promise<RideRequest[]> => {
      const { data, error } = await supabase
        .from("ride_requests")
        .select("*")
        .in("status", ["awaiting", "confirmed", "in_progress"])
        .order("created_at", { ascending: true });
      if (error) throw error;
      return ((data ?? []) as unknown as DbRideRequest[]).map(mapRideRequest);
    },
  });
};

/**
 * One page of every ride request on the platform, newest first, in every
 * status. `ride_requests_select` only widens past your own rides and your own
 * routes for an admin.
 *
 * Paged because the admin screen collects the customer and operator id off
 * every row it is given and asks for all of those names in a single
 * `profiles?id=in.(…)` query string — see `@/lib/paging` for the limit that
 * runs into. The query key carries the page, and the `["ride_requests"]`
 * prefix the Realtime subscription invalidates still covers every page of it.
 */
export const useAllRideRequests = (page = 0) => {
  const { user, isAdmin } = useAuth();
  return useQuery({
    queryKey: ["ride_requests", "all", page],
    enabled: !!user && isAdmin,
    // Keep the current page on screen while the next one loads, so turning a
    // page does not flash the spinner over the whole table.
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<PageResult<RideRequest>> => {
      const { from, to } = pageRange(page);
      const { data, error } = await supabase
        .from("ride_requests")
        .select("*")
        .order("created_at", { ascending: false })
        // created_at alone is not unique, and two rows sharing it could swap
        // places between page turns and leave one of them unreachable.
        .order("id", { ascending: false })
        .range(from, to);
      if (error) throw error;
      return takePage(((data ?? []) as unknown as DbRideRequest[]).map(mapRideRequest), page);
    },
  });
};

export const usePassengerQueue = () =>
  useQuery({
    queryKey: ["passenger_queue"],
    queryFn: async (): Promise<PassengerQueueGroup[]> => {
      const { data, error } = await (supabase.rpc as unknown as (fn: string) => Promise<{ data: Record<string, unknown>[] | null; error: unknown }>)("get_passenger_queue");
      if (error) throw error;
      return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
        originName: row.origin_name as string,
        destinationName: row.destination_name as string,
        originLat: Number(row.origin_lat),
        originLng: Number(row.origin_lng),
        destinationLat: Number(row.destination_lat),
        destinationLng: Number(row.destination_lng),
        requestCount: Number(row.request_count),
        totalPassengers: Number(row.total_passengers),
      }));
    },
  });

export const useCreateRideRequest = () => {
  const qc = useQueryClient();
  const { user } = useAuth();
  return useMutation({
    mutationFn: async (input: RideRequestInput): Promise<RideRequest> => {
      if (!user) throw new Error("Not authenticated");
      // create_ride_request validates the stops, quotes the fare from
      // route_fares + operator_settings and snapshots it on the row.
      const { data, error } = await supabase.rpc("create_ride_request", {
        _route_id: input.routeId,
        _origin_stop_id: input.originStopId,
        _destination_stop_id: input.destinationStopId,
        _passengers: input.passengers,
        _payment_method: input.paymentMethod,
        _scheduled_at: input.scheduledAt ?? null,
        _notes: input.notes ?? null,
      });
      if (error) throw error;
      return mapRideRequest(data as unknown as DbRideRequest);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ride_requests"] });
      qc.invalidateQueries({ queryKey: ["passenger_queue"] });
      qc.invalidateQueries({ queryKey: ["fare_adjustments"] });
    },
  });
};

type DbFareAdjustment = {
  id: string;
  ride_request_id: string;
  changed_by: string | null;
  changed_at: string;
  old_fare_per_seat: number | null;
  new_fare_per_seat: number;
  old_total: number | null;
  new_total: number;
  currency: string;
  reason: string;
};

export const mapFareAdjustment = (a: DbFareAdjustment): RideFareAdjustment => ({
  id: a.id,
  rideRequestId: a.ride_request_id,
  changedBy: a.changed_by ?? undefined,
  changedAt: new Date(a.changed_at),
  oldFarePerSeat: a.old_fare_per_seat == null ? undefined : Number(a.old_fare_per_seat),
  newFarePerSeat: Number(a.new_fare_per_seat),
  oldTotal: a.old_total == null ? undefined : Number(a.old_total),
  newTotal: Number(a.new_total),
  currency: a.currency,
  reason: a.reason,
});

/** Fare corrections on one request, newest first. RLS shows these to the passenger and the operator. */
export const useFareAdjustments = (rideRequestId: string | undefined) =>
  useQuery({
    queryKey: ["fare_adjustments", rideRequestId],
    enabled: !!rideRequestId,
    queryFn: async (): Promise<RideFareAdjustment[]> => {
      const { data, error } = await supabase
        .from("ride_request_fare_adjustments")
        .select("*")
        .eq("ride_request_id", rideRequestId!)
        .order("changed_at", { ascending: false });
      if (error) throw error;
      return ((data ?? []) as unknown as DbFareAdjustment[]).map(mapFareAdjustment);
    },
  });

export const useCancelRideRequest = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase
        .from("ride_requests")
        .update({ status: "cancelled" })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ride_requests"] });
      qc.invalidateQueries({ queryKey: ["passenger_queue"] });
    },
  });
};

export type DispatchInput = {
  id: string;
  /** New per-seat fare; requires `fareReason`. Refused once paid, completed or cancelled. */
  farePerSeat?: number;
  fareReason?: string;
  /** New status; omit to only (re)assign a vehicle. */
  status?: RideRequestStatus;
  /** Vehicle from the operator's own fleet; omit to leave unchanged. */
  vehicleId?: string;
};

/** All operator-side changes go through dispatch_ride_request, which enforces the status state machine. */
export const useDispatchRideRequest = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, status, vehicleId, farePerSeat, fareReason }: DispatchInput): Promise<RideRequest> => {
      const { data, error } = await supabase.rpc("dispatch_ride_request", {
        _id: id,
        _status: status ?? null,
        _vehicle_id: vehicleId ?? null,
        _fare_per_seat: farePerSeat ?? null,
        _fare_reason: fareReason ?? null,
      });
      if (error) throw error;
      return mapRideRequest(data as unknown as DbRideRequest);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ride_requests"] });
      qc.invalidateQueries({ queryKey: ["passenger_queue"] });
    },
  });
};
