/*
 * This software is in the public domain under CC0 1.0 Universal plus a
 * Grant of Patent License.
 */

//! Simulated and local compute accelerator adapter (`moqui.device.ComputeServices.run#ComputeRequest`, F7).
//!
//! Provides a deterministic simulated GPU state with controllable clock/values for tests, plus safe read-only
//! discovery without mandatory GPU crate dependencies in the base build.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use moqui_core::context::ExecutionContext;
use moqui_core::native::{Parameters, ServiceInfo};
use moqui_core::script::{value_items, value_map};
use moqui_lib::error::Error;
use moqui_lib::object::{Value, ValueMap};

#[derive(Debug, Clone)]
pub struct SimGpuState {
    pub power_limit_w: f64,
    pub power_w: f64,
    pub free_bytes: i64,
    pub total_bytes: i64,
    pub temperature_c: f64,
    pub utilization_pct: f64,
    pub clock_ms: i64,
    pub writable: bool,
    pub fail_writes: bool,
    pub ack_without_update: bool,
    pub stale_reads: bool,
}

impl Default for SimGpuState {
    fn default() -> Self {
        Self {
            power_limit_w: 220.0,
            power_w: 220.0,
            free_bytes: 8_589_934_592,
            total_bytes: 8_589_934_592,
            temperature_c: 42.0,
            utilization_pct: 5.0,
            clock_ms: 1_766_400_000_000,
            writable: true,
            fail_writes: false,
            ack_without_update: false,
            stale_reads: false,
        }
    }
}

static SIM_STATE: LazyLock<Mutex<HashMap<String, SimGpuState>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn with_sim_state<R>(device_id: &str, f: impl FnOnce(&mut SimGpuState) -> R) -> R {
    let mut guard = SIM_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(device_id.to_string()).or_default();
    f(entry)
}

fn val_field_string(v: &Value, key: &str) -> Option<String> {
    if let Some(m) = value_map(v) {
        return m.get(key).and_then(Value::as_str).map(str::to_string);
    }
    None
}

fn nested_str(params: &Parameters, obj_key: &str, field_key: &str) -> String {
    if let Some(s) = params
        .get(field_key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return s.to_string();
    }
    params
        .get(obj_key)
        .and_then(|v| val_field_string(v, field_key))
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// Native service function `moqui_device::compute::run_request` for `moqui.device.ComputeServices.run#ComputeRequest`.
pub fn run_request(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    let request_name = nested_str(params, "request", "requestName");
    let request_type = nested_str(params, "request", "requestTypeEnumId");
    if device_id.is_empty() || request_name.is_empty() {
        return Err(Error::new("deviceId and requestName are required"));
    }

    if !SIM_STATE.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&device_id) {
        let ef = ec.factory().entity().ok_or_else(|| Error::new("Entity Engine is not installed"))?;
        let initial = ef.find("moqui.math.Parameter")?
            .eq("deviceId", Value::string(&device_id))
            .eq("parameterDefId", Value::string("SimGpuInitialLimit"))
            .use_cache(false).one()?
            .and_then(|row| row.get("numericValue").and_then(|value| match value {
                Value::F64(v) => Some(*v),
                Value::Decimal(v) => v.to_string().parse().ok(),
                _ => None,
            }))
            .filter(|v| v.is_finite())
            .ok_or_else(|| Error::new(format!("Missing simulator initial power limit for {device_id}")))?;
        SIM_STATE.lock().unwrap_or_else(|e| e.into_inner()).entry(device_id.clone())
            .or_insert_with(|| SimGpuState { power_limit_w: initial, power_w: initial, ..SimGpuState::default() });
    }

    let items = params
        .get("requestItemList")
        .and_then(value_items)
        .unwrap_or_default();

    let mut samples: Vec<Value> = Vec::new();
    let mut item_results: Vec<Value> = Vec::new();

    match request_type.as_str() {
        "DrtDiscovery" => {
            let mut r = ValueMap::default();
            r.insert("requestName".into(), Value::string(&request_name));
            r.insert("status".into(), Value::string("DISCOVERED"));
            r.insert("backend".into(), Value::string("cpu"));
            item_results.push(Value::Map(r));
        }
        "DrtRead" => {
            let (power_limit, free_bytes, total_bytes, temp, util, ts) = with_sim_state(&device_id, |st| {
                if !st.stale_reads {
                    st.clock_ms += 100;
                }
                (
                    st.power_limit_w,
                    st.free_bytes,
                    st.total_bytes,
                    st.temperature_c,
                    st.utilization_pct,
                    st.clock_ms,
                )
            });
            for item in &items {
                let param_id = val_field_string(item, "parameterId").unwrap_or_default();
                let query = val_field_string(item, "query").unwrap_or_default();
                if param_id.is_empty() && query.is_empty() {
                    continue;
                }
                let num_val: f64 = match query.as_str() {
                    "gpu:power_limit" => power_limit,
                    "gpu:free_bytes" => free_bytes as f64,
                    "gpu:total_bytes" => total_bytes as f64,
                    "gpu:temperature_c" => temp,
                    "gpu:utilization_pct" => util,
                    other => {
                        return Err(Error::new(format!(
                            "Unsupported read query `{other}` for request {request_name}"
                        )));
                    }
                };
                let val = num_val.to_string();
                let mut s = ValueMap::default();
                s.insert("deviceId".into(), Value::string(&device_id));
                s.insert("parameterId".into(), Value::string(&param_id));
                s.insert("value".into(), Value::F64(num_val));
                s.insert("sourceTime".into(), Value::I64(ts));
                s.insert("receivedTime".into(), Value::I64(ts));
                s.insert("quality".into(), Value::string("GOOD"));
                samples.push(Value::Map(s));

                let mut ir = ValueMap::default();
                ir.insert("parameterId".into(), Value::string(&param_id));
                ir.insert("value".into(), Value::string(&val));
                ir.insert("status".into(), Value::string("OK"));
                item_results.push(Value::Map(ir));
            }
        }
        "DrtWrite" => {
            let ef = ec
                .factory()
                .entity()
                .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
            let now_ms = value_as_millis(&moqui_core::user::now_value());
            let lease = ef
                .find("moqui.device.DeviceReservation")?
                .eq("deviceId", Value::string(&device_id))
                .use_cache(false)
                .one()?
                .ok_or_else(|| {
                    Error::new(format!(
                        "DEVICE_RESERVATION_REQUIRED: No active DeviceReservation for write on {device_id}"
                    ))
                })?;
            let lease_status = lease.get("statusId").and_then(Value::as_str).unwrap_or("");
            let lease_exp = lease.get("expiresDate").map(value_as_millis).unwrap_or(0);
            if lease_status != "DrsReserved" || lease_exp <= now_ms {
                return Err(Error::new(format!(
                    "DEVICE_RESERVATION_REQUIRED: Device {device_id} reservation is not active (status={lease_status})"
                )));
            }
            for item in &items {
                let param_id = val_field_string(item, "parameterId").unwrap_or_default();
                let query = val_field_string(item, "query").unwrap_or_default();
                if param_id.is_empty() && query.is_empty() {
                    continue;
                }
                if query != "gpu:power_limit:requested" {
                    return Err(Error::new(format!(
                        "Refused write query `{query}`: only `gpu:power_limit:requested` is writable"
                    )));
                }
                let ef = ec
                    .factory()
                    .entity()
                    .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
                let p_row = ef
                    .find("moqui.math.Parameter")?
                    .eq("parameterId", Value::string(&param_id))
                    .eq("deviceId", Value::string(&device_id))
                    .use_cache(false)
                    .one()?
                    .ok_or_else(|| Error::new(format!("Parameter {param_id} not found")))?;
                let alias = p_row
                    .get("parameterAlias")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if alias != "requested" {
                    return Err(Error::new(format!(
                        "Parameter {param_id} must have parameterAlias=requested for write"
                    )));
                }
                let target_w: f64 = p_row
                    .get("numericValue")
                    .or_else(|| p_row.get("parameterValue"))
                    .and_then(|v| match v {
                        Value::F64(n) => Some(*n),
                        Value::I64(n) => Some(*n as f64),
                        Value::I32(n) => Some(f64::from(*n)),
                        Value::Decimal(d) => d.to_string().parse().ok(),
                        Value::String(s) => s.trim().parse().ok(),
                        _ => None,
                    })
                    .ok_or_else(|| Error::new(format!("Invalid numeric numericValue on {param_id}")))?;
                if !(50.0..=600.0).contains(&target_w) {
                    return Err(Error::new(format!(
                        "Requested power limit {target_w} W out of safe bounds [50, 600]"
                    )));
                }
                with_sim_state(&device_id, |st| {
                    if !st.writable || st.fail_writes {
                        return Err(Error::new(format!(
                            "Device {device_id} refused power limit write (read-only or fault)"
                        )));
                    }
                    if !st.ack_without_update {
                        st.power_limit_w = target_w;
                        st.power_w = target_w;
                    }
                    st.clock_ms += 100;
                    Ok(())
                })?;

                let mut ir = ValueMap::default();
                ir.insert("parameterId".into(), Value::string(&param_id));
                ir.insert("value".into(), Value::string(target_w.to_string()));
                ir.insert("status".into(), Value::string("WRITTEN"));
                item_results.push(Value::Map(ir));
            }
        }
        "DrtUnsubscribe" => {
            let mut ir = ValueMap::default();
            ir.insert("requestName".into(), Value::string(&request_name));
            ir.insert("status".into(), Value::string("UNSUBSCRIBED"));
            item_results.push(Value::Map(ir));
        }
        other => {
            return Err(Error::new(format!(
                "Unsupported compute requestTypeEnumId `{other}` on {request_name}"
            )));
        }
    }

    let mut stored_count: i64 = 0;
    if !samples.is_empty() {
        let mut store_in = Parameters::new();
        store_in.insert("requestName".to_string(), Value::string(&request_name));
        store_in.insert("samples".to_string(), Value::List(samples.clone()));
        let store_out = moqui_core::service::sync(
            "moqui.device.DeviceAcquisitionServices.store#Samples",
            &store_in,
        )?;
        stored_count = store_out
            .get("storedCount")
            .and_then(|v| match v {
                Value::I64(n) => Some(*n),
                Value::I32(n) => Some(i64::from(*n)),
                _ => None,
            })
            .unwrap_or(samples.len() as i64);
    }

    let mut out = Parameters::new();
    out.insert("status".to_string(), Value::string("SUCCESS"));
    out.insert("samples".to_string(), Value::List(samples));
    out.insert("storedCount".to_string(), Value::I64(stored_count));
    out.insert("itemResults".to_string(), Value::List(item_results));
    Ok(out)
}

fn value_as_i64(v: &Value) -> Option<i64> {
    match v {
        Value::I64(n) => Some(*n),
        Value::I32(n) => Some(i64::from(*n)),
        Value::Decimal(d) => d.to_string().parse().ok(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn value_as_millis(v: &Value) -> i64 {
    match v {
        Value::Timestamp(ts) => ts.as_millisecond(),
        Value::I64(n) => *n,
        Value::I32(n) => i64::from(*n),
        _ => 0,
    }
}

/// Atomic reservation acquisition (`moqui.device.ComputeServices.acquire#DeviceReservation`, P0.3).
pub fn acquire_reservation(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    let owner_token = nested_str(params, "reservation", "ownerToken");
    if device_id.is_empty() || owner_token.is_empty() {
        return Err(Error::new("deviceId and ownerToken are required"));
    }
    let ttl_s = params
        .get("ttlSeconds")
        .and_then(value_as_i64)
        .filter(|&n| n > 0)
        .ok_or_else(|| Error::new("ttlSeconds (> 0) is required"))?;

    let ef = ec
        .factory()
        .entity()
        .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
    let now_val = moqui_core::user::now_value();
    let now_ms = value_as_millis(&now_val);
    let expires_ts = match &now_val {
        Value::Timestamp(ts) => Value::Timestamp(
            ts.checked_add(std::time::Duration::from_secs(ttl_s as u64))
                .unwrap_or(*ts),
        ),
        _ => Value::I64(now_ms + ttl_s * 1000),
    };

    // Serialize the first acquisition across server processes, before a lease row exists.
    ef.find("moqui.device.Device")?
        .eq("deviceId", Value::string(&device_id))
        .for_update(true)
        .use_cache(false)
        .one()?
        .ok_or_else(|| Error::new(format!("Unknown device {device_id}")))?;
    let cur = ef
        .find("moqui.device.DeviceReservation")?
        .eq("deviceId", Value::string(&device_id))
        .for_update(true)
        .use_cache(false)
        .one()?;

    if let Some(ref row) = cur {
        let status = row.get("statusId").and_then(Value::as_str).unwrap_or("");
        if status == "DrsRestoreFailed" {
            return Err(Error::new(format!(
                "DEVICE_RESTORE_FAILED: Device {device_id} requires reconciliation before reuse"
            )));
        }
        if status == "DrsReserved" {
            // a lease that ran out was never released: its configuration may not be restored
            let expired = row.get("expiresDate").is_none_or(|e| value_as_millis(e) <= now_ms);
            return Err(Error::new(if expired {
                format!(
                    "DEVICE_LEASE_EXPIRED: The reservation of device {device_id} expired without a release; reconcile it before reuse"
                )
            } else {
                format!("DEVICE_BUSY: Device {device_id} has an outstanding reservation")
            }));
        }
    }

    let next_ver: i64 = cur
        .as_ref()
        .and_then(|r| r.get("version"))
        .and_then(value_as_i64)
        .map(|v| v + 1)
        .unwrap_or(1);

    let mut svc_in = Parameters::new();
    svc_in.insert("deviceId".into(), Value::string(&device_id));
    svc_in.insert("ownerToken".into(), Value::string(&owner_token));
    svc_in.insert("version".into(), Value::I64(next_ver));
    svc_in.insert("statusId".into(), Value::string("DrsReserved"));
    svc_in.insert("acquiredDate".into(), now_val.clone());
    svc_in.insert("expiresDate".into(), expires_ts.clone());
    svc_in.insert(
        "previousPowerLimit".into(),
        params.get("previousPowerLimit").cloned().unwrap_or(Value::Null),
    );
    svc_in.insert("lastError".into(), Value::Null);

    if cur.is_some() {
        moqui_core::service::call::sync_with(
            "update#moqui.device.DeviceReservation",
            &svc_in,
            &moqui_core::service::call::CallOptions {
                disable_authz: true,
                ..Default::default()
            },
        )?;
    } else {
        moqui_core::service::call::sync_with(
            "create#moqui.device.DeviceReservation",
            &svc_in,
            &moqui_core::service::call::CallOptions {
                disable_authz: true,
                ..Default::default()
            },
        )?;
    }

    let mut out = Parameters::new();
    out.insert("reservationVersion".into(), Value::I64(next_ver));
    out.insert("acquiredDate".into(), now_val);
    out.insert("expiresDate".into(), expires_ts);
    Ok(out)
}

/// Atomic reservation release (`moqui.device.ComputeServices.release#DeviceReservation`, P0.3).
pub fn release_reservation(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    let owner_token = nested_str(params, "reservation", "ownerToken");
    let req_ver = params.get("reservationVersion").and_then(value_as_i64);
    let restore_failed = params
        .get("restoreFailed")
        .and_then(|v| match v {
            Value::Bool(b) => Some(*b),
            _ => None,
        })
        .unwrap_or(false);
    let last_error = params
        .get("lastError")
        .cloned()
        .unwrap_or(Value::Null);

    let ef = ec
        .factory()
        .entity()
        .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
    let cur = ef
        .find("moqui.device.DeviceReservation")?
        .eq("deviceId", Value::string(&device_id))
        .for_update(true)
        .use_cache(false)
        .one()?;

    let mut released = false;
    if let Some(row) = cur {
        let cur_owner = row.get("ownerToken").and_then(Value::as_str).unwrap_or("");
        let cur_ver = row.get("version").and_then(value_as_i64);
        let ver_ok = req_ver.is_some() && req_ver == cur_ver;
        if cur_owner == owner_token && ver_ok && row.get("statusId").and_then(Value::as_str) == Some("DrsReserved") {
            let status_id = if restore_failed { "DrsRestoreFailed" } else { "DrsReleased" };
            let mut upd = Parameters::new();
            upd.insert("deviceId".into(), Value::string(&device_id));
            upd.insert("statusId".into(), Value::string(status_id));
            upd.insert("lastError".into(), last_error);
            moqui_core::service::call::sync_with(
                "update#moqui.device.DeviceReservation",
                &upd,
                &moqui_core::service::call::CallOptions {
                    disable_authz: true,
                    ..Default::default()
                },
            )?;
            released = true;
        }
    }

    let mut out = Parameters::new();
    out.insert("released".into(), Value::Bool(released));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sim_gpu_state_roundtrip_220_180_220() {
        with_sim_state("GPU_TEST", |st| {
            assert_eq!(st.power_limit_w, 220.0);
            st.power_limit_w = 180.0;
            assert_eq!(st.power_limit_w, 180.0);
            st.power_limit_w = 220.0;
            assert_eq!(st.power_limit_w, 220.0);
        });
    }
}
