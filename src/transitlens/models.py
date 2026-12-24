"""Typed data contracts for TransitLens and GeoQuery MCP."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class FeedProvenance(BaseModel):
    """Source identity, hash, and pre-flight validation status for one GTFS feed."""

    label: str
    sha256: str
    size_bytes: int
    files_present: list[str]
    feed_info: dict[str, str] = Field(default_factory=dict)
    validation_status: Literal["passed_preflight", "warnings", "failed"] = "passed_preflight"
    validation_warnings: list[str] = Field(default_factory=list)
    validator_summary: dict[str, Any] | None = Field(
        default=None,
        description="Optional summary parsed from MobilityData canonical gtfs-validator report.json.",
    )


class FeedInspection(BaseModel):
    """Deterministic summary of a single GTFS feed."""

    schema_version: str = "0.1.0"
    provenance: FeedProvenance
    agency_count: int
    route_count: int
    stop_count: int
    trip_count: int
    stop_time_count: int
    service_id_count: int
    calendar_date_range: tuple[str, str] | None = None
    has_calendar: bool
    has_calendar_dates: bool
    has_shapes: bool
    overnight_stop_times: int
    invalid_coordinate_stops: int


class DiffConfig(BaseModel):
    """Explicit, reproducible parameters for a two-feed GTFS comparison."""

    service_date: str | None = Field(
        default=None,
        description="Explicit comparison date in YYYY-MM-DD format applied to both feeds.",
    )
    service_date_a: str | None = Field(
        default=None,
        description="Optional override comparison date (YYYY-MM-DD) for feed A.",
    )
    service_date_b: str | None = Field(
        default=None,
        description="Optional override comparison date (YYYY-MM-DD) for feed B.",
    )
    day_type: Literal["weekday", "saturday", "sunday"] | None = Field(
        default=None,
        description="Representative day type when an explicit service_date is not provided.",
    )
    time_window_start: str | None = Field(
        default=None,
        description="Optional start of GTFS time window (HH:MM:SS, supports >=24:00:00).",
    )
    time_window_end: str | None = Field(
        default=None,
        description="Optional end of GTFS time window (HH:MM:SS, supports >=24:00:00).",
    )
    stop_move_threshold_m: float = Field(
        default=1.0,
        ge=0.0,
        description="Minimum coordinate displacement in meters to classify a stop as moved.",
    )
    spatial_churn_threshold_m: float = Field(
        default=50.0,
        ge=0.0,
        description="Distance threshold in meters to flag removed+added stop pairs as suspected ID churn.",
    )

    @model_validator(mode="after")
    def _validate_date_options(self) -> DiffConfig:
        if bool(self.service_date_a) != bool(self.service_date_b):
            raise ValueError("service_date_a and service_date_b must be provided together.")
        if self.service_date and (self.service_date_a or self.service_date_b):
            raise ValueError("Cannot combine service_date with service_date_a/service_date_b.")
        if self.day_type and (self.service_date or self.service_date_a or self.service_date_b):
            raise ValueError("Cannot combine day_type with explicit service_date options.")
        return self


class AmbiguityWarning(BaseModel):
    """Explicitly surfaced ambiguity, ID churn suspicion, or data-quality caveat."""

    code: str
    severity: Literal["info", "warning"] = "warning"
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


class RouteDiffRecord(BaseModel):
    """Deterministic scheduled-service comparison for a single route_id."""

    route_id: str
    route_short_name: str = ""
    route_long_name: str = ""
    route_type: str = ""
    status: Literal["added", "removed", "changed", "unchanged"]
    trips_a: int = 0
    trips_b: int = 0
    trips_delta: int = 0
    departures_a: int = 0
    departures_b: int = 0
    departures_delta: int = 0
    avg_headway_min_a: float | None = None
    avg_headway_min_b: float | None = None
    avg_headway_delta_min: float | None = None
    overnight_trips_a: int = 0
    overnight_trips_b: int = 0
    changed_fields: list[str] = Field(default_factory=list)


class StopDiffRecord(BaseModel):
    """Deterministic spatial and scheduled-service comparison for a single stop_id."""

    stop_id: str
    stop_name: str = ""
    stop_lat_a: float | None = None
    stop_lon_a: float | None = None
    stop_lat_b: float | None = None
    stop_lon_b: float | None = None
    moved_meters: float | None = None
    status: Literal["added", "removed", "changed", "unchanged"]
    departures_a: int = 0
    departures_b: int = 0
    departures_delta: int = 0
    routes_served_a: int = 0
    routes_served_b: int = 0
    changed_fields: list[str] = Field(default_factory=list)


class DiffSummary(BaseModel):
    """Top-level deterministic change counts."""

    routes_added: int = 0
    routes_removed: int = 0
    routes_changed: int = 0
    routes_unchanged: int = 0
    stops_added: int = 0
    stops_removed: int = 0
    stops_changed: int = 0
    stops_unchanged: int = 0
    trips_a: int = 0
    trips_b: int = 0
    trips_delta: int = 0
    departures_a: int = 0
    departures_b: int = 0
    departures_delta: int = 0
    overnight_trips_a: int = 0
    overnight_trips_b: int = 0
    ambiguity_count: int = 0


class ResolvedParameters(BaseModel):
    """Exact resolved calculation parameters recorded for reproducibility."""

    resolved_date_a: str
    resolved_date_b: str
    date_resolution_mode: str
    time_window_start: str | None = None
    time_window_end: str | None = None
    stop_move_threshold_m: float
    spatial_churn_threshold_m: float


class DiffReport(BaseModel):
    """Full deterministic, source-linked GTFS version-diff report."""

    schema_version: str = "0.1.0"
    generated_by: str = "transitlens"
    metric_disclaimer: str = (
        "All counts, departures, and headways represent SCHEDULED GTFS timetable service "
        "for the resolved comparison dates, not observed ridership or real-time operations."
    )
    attribution: str | None = Field(
        default=None,
        description="Optional data-source license and attribution text (e.g. CC BY 4.0 credit).",
    )
    parameters: ResolvedParameters
    feed_a: FeedProvenance
    feed_b: FeedProvenance
    summary: DiffSummary
    ambiguities: list[AmbiguityWarning] = Field(default_factory=list)
    routes: list[RouteDiffRecord] = Field(default_factory=list)
    stops: list[StopDiffRecord] = Field(default_factory=list)
