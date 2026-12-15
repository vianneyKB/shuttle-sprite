import { describe, expect, it } from "vitest";
import { groupStopsByBooking, mapBooking, type DbBooking, type DbStop } from "../useBookings";
import { buildRoutePayload, groupStopsByRoute, mapRoute, type DbRoute, type DbRouteStop } from "../useRoutes";
import { mapAssignedVehicle, mapRideRequest, type DbAssignedVehicle, type DbRideRequest } from "../useRideRequests";
import {
  defaultOperatorSettings,
  mapOperatorSettings,
  type DbOperatorSettings,
} from "../useOperatorSettings";
import { mapVehicle, type DbVehicle } from "../useVehicles";
import { mapOperatorApplication, type DbOperatorApplication } from "../useOperatorApplications";

// Postgres numeric columns arrive from PostgREST as strings; the mappers must coerce them.
const num = (s: string) => s as unknown as number;

describe("mapBooking", () => {
  const row: DbBooking = {
    id: "b1",
    vehicle_id: "v1",
    customer_id: "c1",
    customer_name: "Ada",
    customer_email: "ada@example.com",
    customer_phone: "+27 11 000 0000",
    passengers: 3,
    start_date: "2026-10-01",
    end_date: null,
    days_of_week: ["Monday", "Wednesday"],
    time: "08:00",
    duration: num("2.5"),
    total_price: num("250.00"),
    price_breakdown: {
      hourlyRate: 50,
      duration: 2.5,
      subtotal: 125,
      additionalStops: 0,
      additionalStopsCost: 0,
      recurringMultiplier: 2,
      finalTotal: 250,
    },
    status: "pending",
    special_requests: null,
    is_recurring: true,
    payment_method: "prepay",
    payment_status: "pending",
    created_at: "2026-09-15T08:00:00Z",
    updated_at: "2026-09-15T08:00:00Z",
  };
  const stops: DbStop[] = [
    { id: "s2", booking_id: "b1", address: "Sandton", type: "dropoff", stop_order: 1, notes: null },
    { id: "s1", booking_id: "b1", address: "Rosebank", type: "pickup", stop_order: 0, notes: "Gate B" },
  ];

  it("coerces numerics and orders stops", () => {
    const b = mapBooking(row, stops);
    expect(b.duration).toBe(2.5);
    expect(b.totalPrice).toBe(250);
    expect(b.stops.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(b.stops[0].notes).toBe("Gate B");
    expect(b.paymentMethod).toBe("prepay");
    expect(b.paymentStatus).toBe("pending");
    expect(b.createdAt).toBeInstanceOf(Date);
  });

  it("leaves the caller's stop array in its original order", () => {
    // The grouped arrays are reused by the caller, so sorting must not mutate them.
    const given = [...stops];
    mapBooking(row, given);
    expect(given.map((s) => s.id)).toEqual(["s2", "s1"]);
  });

  it("takes its stops from the grouped map, so another booking's never leak in", () => {
    // What fetchBookingsWithStops does: group the one stops query, then map.
    const byBooking = groupStopsByBooking([
      ...stops,
      { id: "sx", booking_id: "other", address: "Elsewhere", type: "stop", stop_order: 0, notes: null },
    ]);
    const b = mapBooking(row, byBooking.get(row.id) ?? []);
    expect(b.stops.map((s) => s.id)).toEqual(["s1", "s2"]);
  });

  it("maps the pricing snapshot (currency, subtotal, tax)", () => {
    const b = mapBooking(
      {
        ...row,
        currency: "ZAR",
        subtotal: num("217.39"),
        tax_rate: num("15.00"),
        tax_amount: num("32.61"),
        total_price: num("250.00"),
        price_breakdown: { ...row.price_breakdown, currency: "ZAR", taxRate: 15, taxLabel: "VAT", taxAmount: 32.61, subtotal: 217.39 },
      },
      []
    );
    expect(b.currency).toBe("ZAR");
    expect(b.subtotal).toBe(217.39);
    expect(b.taxRate).toBe(15);
    expect(b.taxAmount).toBe(32.61);
    expect(b.totalPrice).toBe(250);
    expect(b.basePriceBreakdown.taxLabel).toBe("VAT");
    expect(b.basePriceBreakdown.currency).toBe("ZAR");
  });

  it("defaults payment and pricing fields for legacy rows without them", () => {
    const { payment_method: _pm, payment_status: _ps, ...legacy } = row;
    const b = mapBooking(legacy as DbBooking, []);
    expect(b.paymentMethod).toBe("cash");
    expect(b.paymentStatus).toBe("not_required");
    // No snapshot columns → whole total is the subtotal, no tax, platform default currency.
    expect(b.currency).toBe("ZAR");
    expect(b.subtotal).toBe(250);
    expect(b.taxRate).toBe(0);
    expect(b.taxAmount).toBe(0);
    expect(b.basePriceBreakdown.currency).toBe("ZAR");
    expect(b.basePriceBreakdown.additionalStopFee).toBe(0);
  });
});

describe("groupStopsByBooking", () => {
  const stops: DbStop[] = [
    { id: "s2", booking_id: "b1", address: "Sandton", type: "dropoff", stop_order: 1, notes: null },
    { id: "sx", booking_id: "b2", address: "Elsewhere", type: "stop", stop_order: 0, notes: null },
    { id: "s1", booking_id: "b1", address: "Rosebank", type: "pickup", stop_order: 0, notes: "Gate B" },
  ];

  it("hands each booking only its own stops", () => {
    const byBooking = groupStopsByBooking(stops);
    expect([...byBooking.keys()].sort()).toEqual(["b1", "b2"]);
    expect(byBooking.get("b1")!.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(byBooking.get("b2")!.map((s) => s.id)).toEqual(["sx"]);
  });

  it("has no entry for a booking with no stops, so the caller falls back to []", () => {
    expect(groupStopsByBooking(stops).get("b3")).toBeUndefined();
    expect(groupStopsByBooking([]).size).toBe(0);
  });
});

describe("mapRoute", () => {
  const route: DbRoute = {
    id: "r1",
    operator_id: "o1",
    name: "Airport shuttle",
    description: null,
    operating_hours: "06:00–22:00",
    geometry: { type: "LineString", coordinates: [[28.24, -26.13], [28.05, -26.2]] },
    is_active: true,
    created_at: "2026-09-15T08:00:00Z",
    updated_at: "2026-09-15T08:00:00Z",
  };
  const stops: DbRouteStop[] = [
    { id: "b", route_id: "r1", name: "CBD", description: null, stop_order: 1, lat: num("-26.2041"), lng: num("28.0473") },
    { id: "a", route_id: "r1", name: "OR Tambo", description: "Terminal A", stop_order: 0, lat: -26.1367, lng: 28.2411 },
  ];

  it("sorts stops by order and coerces coordinates to numbers", () => {
    const r = mapRoute(route, stops);
    expect(r.stops.map((s) => s.name)).toEqual(["OR Tambo", "CBD"]);
    expect(r.stops[1].lat).toBe(-26.2041);
    expect(typeof r.stops[1].lng).toBe("number");
    expect(r.operatingHours).toBe("06:00–22:00");
    expect(r.description).toBeUndefined();
  });

  it("falls back to an empty LineString when geometry is missing", () => {
    const r = mapRoute({ ...route, geometry: null as unknown as GeoJSON.LineString }, []);
    expect(r.geometry).toEqual({ type: "LineString", coordinates: [] });
  });

  it("carries the active flag through, so a hidden route reads as hidden", () => {
    expect(mapRoute(route, []).isActive).toBe(true);
    expect(mapRoute({ ...route, is_active: false }, []).isActive).toBe(false);
  });

  it("leaves the caller's stop array in its original order", () => {
    // The grouped arrays are reused by the caller, so sorting must not mutate them.
    const given = [...stops];
    mapRoute(route, given);
    expect(given.map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("takes its stops from the grouped map, so another route's never leak in", () => {
    // What fetchRoutesWithStops does: group the one stops query, then map.
    const byRoute = groupStopsByRoute([
      ...stops,
      { id: "x", route_id: "other", name: "Elsewhere", description: null, stop_order: 0, lat: 0, lng: 0 },
    ]);
    const r = mapRoute(route, byRoute.get(route.id) ?? []);
    expect(r.stops.map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("groupStopsByRoute", () => {
  const stop = (id: string, routeId: string, order: number): DbRouteStop => ({
    id,
    route_id: routeId,
    name: id,
    description: null,
    stop_order: order,
    lat: 0,
    lng: 0,
  });

  it("buckets every stop under its own route", () => {
    const byRoute = groupStopsByRoute([
      stop("a", "r1", 0),
      stop("b", "r2", 0),
      stop("c", "r1", 1),
    ]);
    expect([...byRoute.keys()].sort()).toEqual(["r1", "r2"]);
    expect(byRoute.get("r1")!.map((s) => s.id)).toEqual(["a", "c"]);
    expect(byRoute.get("r2")!.map((s) => s.id)).toEqual(["b"]);
  });

  it("returns an empty map for no stops, so a stopless route maps to []", () => {
    const byRoute = groupStopsByRoute([]);
    expect(byRoute.size).toBe(0);
    expect(byRoute.get("r1") ?? []).toEqual([]);
  });
});

describe("buildRoutePayload", () => {
  const input = { name: "Airport shuttle", description: "Via CBD", operatingHours: "06:00–22:00" };

  it("defaults a route to visible and maps the optional fields to null", () => {
    const p = buildRoutePayload("o1", { name: "Airport shuttle" });
    expect(p.operator_id).toBe("o1");
    expect(p.is_active).toBe(true);
    expect(p.description).toBeNull();
    expect(p.operating_hours).toBeNull();
    expect(p.geometry).toEqual({ type: "LineString", coordinates: [] });
  });

  it("keeps a route hidden when the caller says so", () => {
    // The edit dialog passes the route's current flag; saving must not undo the
    // Active switch on the card.
    expect(buildRoutePayload("o1", { ...input, isActive: false }).is_active).toBe(false);
    expect(buildRoutePayload("o1", { ...input, isActive: true }).is_active).toBe(true);
  });
});

describe("mapRideRequest", () => {
  it("maps nullable columns to undefined and coerces coordinates", () => {
    const row: DbRideRequest = {
      id: "q1",
      customer_id: "c1",
      route_id: null,
      origin_name: "Mall A",
      origin_lat: num("-26.1"),
      origin_lng: num("28.1"),
      destination_name: "Mall B",
      destination_lat: -26.2,
      destination_lng: 28.2,
      passengers: 2,
      payment_method: "cash",
      payment_status: "not_required",
      status: "awaiting",
      scheduled_at: null,
      notes: null,
      created_at: "2026-09-15T08:00:00Z",
      updated_at: "2026-09-15T08:00:00Z",
    };
    const r = mapRideRequest(row);
    expect(r.routeId).toBeUndefined();
    expect(r.scheduledAt).toBeUndefined();
    expect(r.notes).toBeUndefined();
    expect(r.originLat).toBe(-26.1);
    expect(r.status).toBe("awaiting");
    // Not yet dispatched (and legacy rows lack the columns entirely).
    expect(r.operatorId).toBeUndefined();
    expect(r.vehicleId).toBeUndefined();
    expect(r.assignedAt).toBeUndefined();
  });

  it("maps dispatch columns once an operator has taken the request", () => {
    const r = mapRideRequest({
      id: "q2",
      customer_id: "c1",
      route_id: "r1",
      origin_name: "A",
      origin_lat: 1,
      origin_lng: 2,
      destination_name: "B",
      destination_lat: 3,
      destination_lng: 4,
      passengers: 1,
      payment_method: "cash",
      payment_status: "not_required",
      status: "in_progress",
      scheduled_at: null,
      notes: null,
      operator_id: "op1",
      vehicle_id: "v9",
      assigned_at: "2026-09-17T08:00:00Z",
      started_at: "2026-09-17T08:10:00Z",
      completed_at: null,
      created_at: "2026-09-17T07:00:00Z",
      updated_at: "2026-09-17T08:10:00Z",
    });
    expect(r.operatorId).toBe("op1");
    expect(r.vehicleId).toBe("v9");
    expect(r.assignedAt).toBeInstanceOf(Date);
    expect(r.startedAt?.toISOString()).toBe("2026-09-17T08:10:00.000Z");
    expect(r.completedAt).toBeUndefined();
  });
});

describe("mapAssignedVehicle", () => {
  it("renames vehicle_id to id and coerces the numerics", () => {
    const row: DbAssignedVehicle = {
      vehicle_id: "v9",
      make: "Toyota",
      model: "Quantum",
      year: num("2022"),
      capacity: num("14"),
    };
    expect(mapAssignedVehicle(row)).toEqual({
      id: "v9",
      make: "Toyota",
      model: "Quantum",
      year: 2022,
      capacity: 14,
    });
  });
});

describe("mapVehicle", () => {
  it("coerces prices and rating, and defaults image/features", () => {
    const row: DbVehicle = {
      id: "v1",
      operator_id: "o1",
      make: "Toyota",
      model: "Quantum",
      year: 2022,
      capacity: 14,
      price_per_hour: num("45.50"),
      price_per_day: num("320"),
      location: "Johannesburg",
      features: null as unknown as string[],
      image: null,
      available: true,
      rating: num("4.5"),
      reviews: 12,
      created_at: "2026-09-15T08:00:00Z",
      updated_at: "2026-09-15T08:00:00Z",
    };
    const v = mapVehicle(row);
    expect(v.currency).toBe("ZAR");
    expect(mapVehicle(row, "USD").currency).toBe("USD");
    expect(v.pricePerHour).toBe(45.5);
    expect(v.pricePerDay).toBe(320);
    expect(v.rating).toBe(4.5);
    expect(v.features).toEqual([]);
    expect(v.image).toBe("");
    expect(v.operatorName).toBe("Operator");
  });
});

describe("mapOperatorApplication", () => {
  const pending: DbOperatorApplication = {
    id: "app1",
    user_id: "u1",
    status: "pending",
    requested_at: "2026-10-01T09:30:00Z",
    decided_at: null,
    decided_by: null,
    decision_note: null,
  };

  it("leaves the decision fields undefined while the application waits", () => {
    const a = mapOperatorApplication(pending);
    expect(a.status).toBe("pending");
    expect(a.requestedAt).toEqual(new Date("2026-10-01T09:30:00Z"));
    expect(a.decidedAt).toBeUndefined();
    expect(a.decidedBy).toBeUndefined();
    expect(a.decisionNote).toBeUndefined();
  });

  it("reads back the decision, the admin who made it and the reason", () => {
    const a = mapOperatorApplication({
      ...pending,
      status: "rejected",
      decided_at: "2026-10-03T07:00:00Z",
      decided_by: "admin1",
      decision_note: "No operating licence on file",
    });
    expect(a.status).toBe("rejected");
    expect(a.decidedAt).toEqual(new Date("2026-10-03T07:00:00Z"));
    expect(a.decidedBy).toBe("admin1");
    expect(a.decisionNote).toBe("No operating licence on file");
  });
});

describe("mapOperatorSettings", () => {
  const row: DbOperatorSettings = {
    operator_id: "o1",
    currency: "KES",
    tax_rate: num("16.00"),
    tax_label: "VAT",
    prices_include_tax: true,
    additional_stop_fee: num("20.00"),
    payment_provider: "stripe",
  };

  it("coerces the numerics and carries the provider through", () => {
    expect(mapOperatorSettings(row)).toEqual({
      operatorId: "o1",
      currency: "KES",
      taxRate: 16,
      taxLabel: "VAT",
      pricesIncludeTax: true,
      additionalStopFee: 20,
      paymentProvider: "stripe",
    });
  });

  it("falls back to Paystack for a row written before the column existed", () => {
    expect(mapOperatorSettings({ ...row, payment_provider: null })).toMatchObject({
      paymentProvider: "paystack",
    });
    // A provider this build has no adapter for must not reach the Edge Function.
    expect(mapOperatorSettings({ ...row, payment_provider: "worldpay" })).toMatchObject({
      paymentProvider: "paystack",
    });
  });

  it("matches the database defaults until the operator saves", () => {
    expect(defaultOperatorSettings("o1")).toEqual({
      operatorId: "o1",
      currency: "ZAR",
      taxRate: 15,
      taxLabel: "VAT",
      pricesIncludeTax: false,
      additionalStopFee: 15,
      paymentProvider: "paystack",
    });
  });
});
