/*
 * This software is in the public domain under CC0 1.0 Universal plus a
 * Grant of Patent License.
 */

//! Compute accelerator drivers: a deterministic simulated GPU for tests (`moqui.device.ComputeServices.run#ComputeRequest`)
//! and NVIDIA GPUs through `nvidia-smi` (`run#NvidiaRequest`), behind one request flow. Which a device uses is the
//! `runServiceName` of its `DeviceRequest`s.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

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
    /// The power limit bounds the simulated hardware reports, as a real GPU reports its own.
    pub min_limit_w: f64,
    pub max_limit_w: f64,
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
            min_limit_w: 50.0,
            max_limit_w: 600.0,
        }
    }
}

static SIM_STATE: LazyLock<Mutex<HashMap<String, SimGpuState>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// One lock per device: the requests to a device run one at a time in this process, so a command already sent ends
/// before the next one is checked against the claim of the device.
static DRIVER_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn driver_lock(device_id: &str) -> Arc<Mutex<()>> {
    let mut locks = DRIVER_LOCKS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    locks.entry(device_id.to_string()).or_default().clone()
}

fn integer_of(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::I64(n) => Some(*n),
        Value::I32(n) => Some(i64::from(*n)),
        Value::Decimal(d) => d.to_string().parse().ok(),
        Value::F64(n) if n.fract() == 0.0 && n.is_finite() => Some(*n as i64),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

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

/// What one reading of an accelerator gives: each value the device reports, `None` where it reports none.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Readings {
    pub power_limit_w: Option<f64>,
    pub free_bytes: Option<f64>,
    pub total_bytes: Option<f64>,
    pub temperature_c: Option<f64>,
    pub utilization_pct: Option<f64>,
    pub min_limit_w: Option<f64>,
    pub max_limit_w: Option<f64>,
    pub time_ms: i64,
}

impl Readings {
    /// The value of a read query of a `DeviceRequestItem`, or why there is none.
    fn of(&self, query: &str, device_id: &str, request_name: &str) -> Result<f64, Error> {
        let value = match query {
            "gpu:power_limit" => self.power_limit_w,
            "gpu:free_bytes" => self.free_bytes,
            "gpu:total_bytes" => self.total_bytes,
            "gpu:temperature_c" => self.temperature_c,
            "gpu:utilization_pct" => self.utilization_pct,
            other => return Err(Error::new(format!("Unsupported read query `{other}` for request {request_name}"))),
        };
        value.ok_or_else(|| Error::new(format!("Device {device_id} reports no value for `{query}`")))
    }
}

/// An accelerator a compute request reads and writes: the simulated one of the tests (`run#ComputeRequest`), or an
/// NVIDIA GPU through `nvidia-smi` (`run#NvidiaRequest`).
trait Accelerator {
    /// The Candle backend that computes on it.
    fn backend(&self) -> &'static str;
    /// Its name and ordinal on its machine, for a discovery.
    fn discover(&mut self) -> Result<(String, Option<i64>), Error>;
    /// One reading of all its values.
    fn read(&mut self) -> Result<Readings, Error>;
    /// The lowest and highest power limit it accepts, as it reports them.
    fn power_limit_bounds(&mut self) -> Result<(Option<f64>, Option<f64>), Error> {
        self.read().map(|r| (r.min_limit_w, r.max_limit_w))
    }
    /// Sets its power limit, which `power_limit_bounds` has said is within its bounds.
    fn write_power_limit(&mut self, watts: f64) -> Result<(), Error>;
}

/// The simulated accelerator of a device: its state lives in the driver process, from `SimGpuInitialLimit` once.
struct Simulated {
    device_id: String,
}

impl Accelerator for Simulated {
    fn backend(&self) -> &'static str {
        "cpu"
    }

    fn discover(&mut self) -> Result<(String, Option<i64>), Error> {
        Ok((format!("Simulated accelerator {}", self.device_id), None))
    }

    fn read(&mut self) -> Result<Readings, Error> {
        Ok(with_sim_state(&self.device_id, |st| {
            if !st.stale_reads {
                st.clock_ms += 100;
            }
            Readings {
                power_limit_w: Some(st.power_limit_w),
                free_bytes: Some(st.free_bytes as f64),
                total_bytes: Some(st.total_bytes as f64),
                temperature_c: Some(st.temperature_c),
                utilization_pct: Some(st.utilization_pct),
                min_limit_w: Some(st.min_limit_w),
                max_limit_w: Some(st.max_limit_w),
                time_ms: st.clock_ms,
            }
        }))
    }

    fn power_limit_bounds(&mut self) -> Result<(Option<f64>, Option<f64>), Error> {
        Ok(with_sim_state(&self.device_id, |st| (Some(st.min_limit_w), Some(st.max_limit_w))))
    }

    fn write_power_limit(&mut self, watts: f64) -> Result<(), Error> {
        let device_id = self.device_id.clone();
        with_sim_state(&device_id, |st| {
            if !st.writable || st.fail_writes {
                return Err(Error::new(format!("Device {device_id} refused power limit write (read-only or fault)")));
            }
            if !st.ack_without_update {
                st.power_limit_w = watts;
                st.power_w = watts;
            }
            st.clock_ms += 100;
            Ok(())
        })
    }
}

/// An NVIDIA GPU, found by the `uuid` of its `PhysicalDevice`, read and written through `nvidia-smi`, NVML's own
/// command: no library of its own is linked, and a machine without the driver says so at the first request.
struct Nvidia {
    program: String,
    timeout: std::time::Duration,
    uuid: String,
}

/// The fields of one `--query-gpu` reading, in the order `parse_readings` reads them.
const NVIDIA_FIELDS: &str = "power.limit,memory.free,memory.total,temperature.gpu,utilization.gpu,power.min_limit,power.max_limit";

/// The values of one line of `nvidia-smi --query-gpu=NVIDIA_FIELDS --format=csv,noheader,nounits`: memory in MiB,
/// given back in bytes; a field the GPU does not report (`[N/A]`, `[Not Supported]`) is `None`.
pub fn parse_readings(line: &str, time_ms: i64) -> Result<Readings, Error> {
    let cells: Vec<&str> = line.trim().split(',').map(str::trim).collect();
    if cells.len() != 7 {
        return Err(Error::new(format!("nvidia-smi gave {} fields, not 7: `{}`", cells.len(), line.trim())));
    }
    let num = |i: usize| cells[i].parse::<f64>().ok().filter(|v| v.is_finite());
    let mib = |i: usize| num(i).map(|v| v * 1_048_576.0);
    Ok(Readings {
        power_limit_w: num(0),
        free_bytes: mib(1),
        total_bytes: mib(2),
        temperature_c: num(3),
        utilization_pct: num(4),
        min_limit_w: num(5),
        max_limit_w: num(6),
        time_ms,
    })
}

/// Runs `program` with `args` and gives its standard output, or an error with its standard error when it fails or
/// does not end within `timeout` (it is then killed).
pub fn run_command(program: &str, args: &[String], timeout: std::time::Duration) -> Result<String, Error> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| Error::new(format!("Cannot run {program}: {e}")))?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Error::new(format!("{program} did not end within {} ms", timeout.as_millis())));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(10)),
            Err(e) => return Err(Error::new(format!("Waiting for {program}: {e}"))),
        }
    }
    let out = child.wait_with_output().map_err(|e| Error::new(format!("Reading {program}: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = String::from_utf8_lossy(&out.stdout);
        let why = if err.trim().is_empty() { msg.trim().to_string() } else { err.trim().to_string() };
        return Err(Error::new(format!("{program} failed ({}): {why}", out.status)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

impl Nvidia {
    fn run(&self, args: &[&str]) -> Result<String, Error> {
        let mut all = vec![format!("--id={}", self.uuid)];
        all.extend(args.iter().map(|a| a.to_string()));
        run_command(&self.program, &all, self.timeout)
    }
}

impl Accelerator for Nvidia {
    fn backend(&self) -> &'static str {
        "cuda"
    }

    fn discover(&mut self) -> Result<(String, Option<i64>), Error> {
        let out = self.run(&["--query-gpu=name,index", "--format=csv,noheader"])?;
        let line = out.lines().next().unwrap_or("").trim();
        let (name, index) = line.rsplit_once(',').ok_or_else(|| Error::new(format!("nvidia-smi gave `{line}` for a discovery")))?;
        Ok((name.trim().to_string(), index.trim().parse().ok()))
    }

    fn read(&mut self) -> Result<Readings, Error> {
        let query = format!("--query-gpu={NVIDIA_FIELDS}");
        let out = self.run(&[&query, "--format=csv,noheader,nounits"])?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        parse_readings(out.lines().next().unwrap_or(""), now)
    }

    fn write_power_limit(&mut self, watts: f64) -> Result<(), Error> {
        self.run(&[&format!("--power-limit={watts}")]).map(|_| ())
    }
}

/// Native service function `moqui_device::compute::run_request` for `moqui.device.ComputeServices.run#ComputeRequest`:
/// the simulated accelerator.
pub fn run_request(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    if device_id.is_empty() {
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
    run_with(ec, params, &mut Simulated { device_id: device_id.clone() })
}

/// Native service function `moqui_device::compute::run_nvidia_request` for
/// `moqui.device.ComputeServices.run#NvidiaRequest`: an NVIDIA GPU, the `uuid` of the device's `PhysicalDevice`, through
/// the `nvidia-smi` of `moqui-device@nvidia-smi` within `moqui-device@nvidia-smi-timeout-ms`.
pub fn run_nvidia_request(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    if device_id.is_empty() {
        return Err(Error::new("deviceId and requestName are required"));
    }
    let conf = |key: &str| -> Result<String, Error> {
        ec.factory()
            .conf_value(&format!("moqui-device@{key}"))
            .map(|v| v.value.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| Error::new(format!("CONF_MISSING: Missing moqui-device@{key} in MoquiConf.xml")))
    };
    let program = conf("nvidia-smi")?;
    let timeout_ms: u64 = conf("nvidia-smi-timeout-ms")?
        .parse()
        .map_err(|_| Error::new("moqui-device@nvidia-smi-timeout-ms is not a number of milliseconds"))?;
    let ef = ec.factory().entity().ok_or_else(|| Error::new("Entity Engine is not installed"))?;
    let uuid = ef
        .find("moqui.device.PhysicalDevice")?
        .eq("deviceId", Value::string(&device_id))
        .use_cache(false)
        .one()?
        .and_then(|r| r.get("uuid").and_then(Value::as_str).map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::new(format!("Device {device_id} has no PhysicalDevice uuid to find its GPU by")))?;
    run_with(ec, params, &mut Nvidia { program, timeout: std::time::Duration::from_millis(timeout_ms), uuid })
}

/// A compute request on an accelerator: a discovery, a reading of its `DeviceRequestItem` queries stored as samples,
/// or a write of the requested power limit to a device a preparation holds (`claim#ComputeDevice`), within the
/// bounds the accelerator reports.
fn run_with(ec: &ExecutionContext, params: &Parameters, acc: &mut dyn Accelerator) -> Result<Parameters, Error> {
    let device_id = nested_str(params, "device", "deviceId");
    let request_name = nested_str(params, "request", "requestName");
    let request_type = nested_str(params, "request", "requestTypeEnumId");
    if device_id.is_empty() || request_name.is_empty() {
        return Err(Error::new("deviceId and requestName are required"));
    }
    let items = params
        .get("requestItemList")
        .and_then(value_items)
        .unwrap_or_default();
    // requests to one device wait for each other; a request of a preparation is checked against its claim right
    // before it goes to the device, and a write always belongs to one
    let lock = driver_lock(&device_id);
    let _serial = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let generation = integer_of(params.get("claimGeneration"));
    if request_type == "DrtWrite" && generation.is_none() {
        return Err(Error::new(format!(
            "DEVICE_NOT_CLAIMED: A write to {device_id} needs the claimGeneration of the preparation that holds it"
        )));
    }
    if let Some(g) = generation {
        check_generation(ec, &device_id, g, false)?;
    }

    let mut samples: Vec<Value> = Vec::new();
    let mut item_results: Vec<Value> = Vec::new();

    match request_type.as_str() {
        "DrtDiscovery" => {
            let (name, ordinal) = acc.discover()?;
            let mut r = ValueMap::default();
            r.insert("requestName".into(), Value::string(&request_name));
            r.insert("status".into(), Value::string("DISCOVERED"));
            r.insert("backend".into(), Value::string(acc.backend()));
            r.insert("name".into(), Value::string(&name));
            if let Some(o) = ordinal {
                r.insert("ordinal".into(), Value::I64(o));
            }
            item_results.push(Value::Map(r));
        }
        "DrtRead" => {
            let readings = acc.read()?;
            for item in &items {
                let param_id = val_field_string(item, "parameterId").unwrap_or_default();
                let query = val_field_string(item, "query").unwrap_or_default();
                if param_id.is_empty() && query.is_empty() {
                    continue;
                }
                let num_val = readings.of(&query, &device_id, &request_name)?;
                let ts = readings.time_ms;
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
                ir.insert("value".into(), Value::string(num_val.to_string()));
                ir.insert("status".into(), Value::string("OK"));
                item_results.push(Value::Map(ir));
            }
        }
        "DrtWrite" => {
            // a write goes only to a device that a preparation holds (claim#ComputeDevice): checked above
            let ef = ec
                .factory()
                .entity()
                .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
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
                    .filter(|v: &f64| v.is_finite())
                    .ok_or_else(|| Error::new(format!("Invalid numeric numericValue on {param_id}")))?;
                // the bounds the accelerator itself reports: a limit outside them is refused before it is sent
                let (Some(min), Some(max)) = acc.power_limit_bounds()? else {
                    return Err(Error::new(format!("Device {device_id} reports no power limit bounds: no write is sent")));
                };
                if !(min..=max).contains(&target_w) {
                    return Err(Error::new(format!(
                        "Requested power limit {target_w} W out of the device's bounds [{min}, {max}]"
                    )));
                }
                acc.write_power_limit(target_w)?;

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

/// The device row, read with a lock until the transaction ends: two preparations wait for each other here.
fn locked_device(ec: &ExecutionContext, device_id: &str) -> Result<moqui_core::entity::EntityValue, Error> {
    let ef = ec
        .factory()
        .entity()
        .ok_or_else(|| Error::new("Entity Engine is not installed"))?;
    let row = ef
        .find("moqui.device.Device")?
        .eq("deviceId", Value::string(device_id))
        .for_update(true)
        .use_cache(false)
        .one()?
        .ok_or_else(|| Error::new(format!("Unknown device {device_id}")))?;
    Ok(row)
}

fn text_of(row: &moqui_core::entity::EntityValue, field: &str) -> Option<String> {
    row.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// The device is held by the claim of generation `generation`: it runs and no later claim or reconciliation has
/// passed it. `lock` reads the row with a lock until the transaction ends.
fn check_generation(ec: &ExecutionContext, device_id: &str, generation: i64, lock: bool) -> Result<(), Error> {
    let row = if lock {
        locked_device(ec, device_id)?
    } else {
        ec.factory()
            .entity()
            .ok_or_else(|| Error::new("Entity Engine is not installed"))?
            .find("moqui.device.Device")?
            .eq("deviceId", Value::string(device_id))
            .use_cache(false)
            .one()?
            .ok_or_else(|| Error::new(format!("Unknown device {device_id}")))?
    };
    let status = text_of(&row, "statusId").unwrap_or_default();
    let current = integer_of(row.get("claimGeneration")).unwrap_or(0);
    if current != generation {
        return Err(Error::new(format!(
            "DEVICE_CLAIM_STALE: Device {device_id} is at claim {current}, not {generation}: a later claim or a reconciliation passed this one"
        )));
    }
    if status != "DbsRun" {
        return Err(Error::new(format!(
            "DEVICE_NOT_CLAIMED: Device {device_id} is not held by a preparation (status {status})"
        )));
    }
    Ok(())
}

/// `moqui.device.ComputeServices.check#ComputeClaim`: the claim still holds the device, read under the lock of its
/// row, so a write in the same transaction is made under that claim or not at all.
pub fn check_claim(ec: &ExecutionContext, _service: &ServiceInfo<'_>, params: &Parameters) -> Result<Parameters, Error> {
    let device_id = nested_str(params, "device", "deviceId");
    let generation = integer_of(params.get("claimGeneration"))
        .ok_or_else(|| Error::new("claimGeneration is required"))?;
    check_generation(ec, &device_id, generation, true)?;
    Ok(Parameters::new())
}

fn update_device(fields: Vec<(&str, Value)>) -> Result<(), Error> {
    let mut upd = Parameters::new();
    for (k, v) in fields {
        upd.insert(k.into(), v);
    }
    moqui_core::service::call::sync_with(
        "update#moqui.device.Device",
        &upd,
        &moqui_core::service::call::CallOptions {
            disable_authz: true,
            ..Default::default()
        },
    )?;
    Ok(())
}

/// `moqui.device.ComputeServices.claim#ComputeDevice`: a device at standstill goes to `DbsRun` with the rule set of the
/// preparation, under the lock of its row; one that runs is busy, one in `DbsErrorStop` waits for a reconciliation.
pub fn claim_device(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    if device_id.is_empty() {
        return Err(Error::new("deviceId is required"));
    }
    let row = locked_device(ec, &device_id)?;
    match text_of(&row, "statusId").as_deref() {
        Some("DbsRun") | Some("DbsSynchronizedRun") => {
            return Err(Error::new(format!("DEVICE_BUSY: Device {device_id} is running")));
        }
        Some("DbsErrorStop") => {
            return Err(Error::new(format!(
                "DEVICE_RESTORE_FAILED: Device {device_id} is in error stop; reconcile it before reuse"
            )));
        }
        Some("DbsDisabled") => {
            return Err(Error::new(format!("DEVICE_UNAVAILABLE: Device {device_id} is disabled")));
        }
        _ => {}
    }
    // the fencing token: each claim takes the next generation, and only it may then write, restore or release
    let generation = integer_of(row.get("claimGeneration")).unwrap_or(0) + 1;
    let mut out = Parameters::new();
    out.insert("claimGeneration".into(), Value::I64(generation));
    out.insert("previousStatusId".into(), text_of(&row, "statusId").map_or(Value::Null, Value::string));
    out.insert("previousRuleSetId".into(), text_of(&row, "deviceRuleSetId").map_or(Value::Null, Value::string));
    out.insert("previousRuleId".into(), text_of(&row, "deviceRuleId").map_or(Value::Null, Value::string));
    update_device(vec![
        ("deviceId", Value::string(&device_id)),
        ("statusId", Value::string("DbsRun")),
        ("claimGeneration", Value::I64(generation)),
        ("deviceRuleSetId", params.get("deviceRuleSetId").cloned().unwrap_or(Value::Null)),
        ("deviceRuleId", params.get("deviceRuleId").cloned().unwrap_or(Value::Null)),
    ])?;
    Ok(out)
}

/// `moqui.device.ComputeServices.release#ComputeDevice`: a running device goes back to its status and rule set before
/// the claim, or to `DbsErrorStop` when its configuration was not restored; a release with another claim's generation
/// is refused (`DEVICE_CLAIM_STALE`).
pub fn release_device(
    ec: &ExecutionContext,
    _service: &ServiceInfo<'_>,
    params: &Parameters,
) -> Result<Parameters, Error> {
    if !moqui_core::user::has_permission("DEVICE_OPERATE")? {
        return Err(Error::new("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission"));
    }
    let device_id = nested_str(params, "device", "deviceId");
    let restore_failed = matches!(params.get("restoreFailed"), Some(Value::Bool(true)));
    let generation = integer_of(params.get("claimGeneration"))
        .ok_or_else(|| Error::new("claimGeneration is required"))?;
    // only the claim that holds the device releases it: a late release after a reconciliation changes nothing
    check_generation(ec, &device_id, generation, true)?;
    let mut out = Parameters::new();
    let back = |k: &str| params.get(k).cloned().unwrap_or(Value::Null);
    let status = if restore_failed {
        Value::string("DbsErrorStop")
    } else {
        match back("previousStatusId") {
            Value::Null => Value::string("DbsStandstill"),
            v => v,
        }
    };
    update_device(vec![
        ("deviceId", Value::string(&device_id)),
        ("statusId", status),
        ("deviceRuleSetId", back("previousRuleSetId")),
        ("deviceRuleId", back("previousRuleId")),
    ])?;
    out.insert("released".into(), Value::Bool(true));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake `nvidia-smi` in a directory of its own: it answers a reading with `line`, records each power limit set
    /// in `limit.txt`, and fails a write above 300 W as the real one fails without the rights.
    fn fake_nvidia_smi(name: &str, line: &str) -> (std::path::PathBuf, String) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("moqui-device-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("nvidia-smi");
        let body = format!(
            "#!/bin/sh\ncase \"$1\" in --id=GPU-1) ;; *) echo \"No device found for $1\" >&2; exit 6;; esac\ncase \"$2\" in\n  --query-gpu=name,index) echo 'NVIDIA Test GPU, 3';;\n  --query-gpu=*) echo '{line}';;\n  --power-limit=*) w=${{2#--power-limit=}}; if [ \"${{w%.*}}\" -gt 300 ]; then echo 'Insufficient Permissions' >&2; exit 4; fi; echo \"$w\" > \"{dir}/limit.txt\"; echo \"Power limit set to $w W\";;\n  --sleep) sleep 5;;\nesac\n",
            dir = dir.display()
        );
        std::fs::write(&script, body).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        (dir, script.display().to_string())
    }

    #[test]
    fn nvidia_smi_readings_are_parsed_with_memory_in_bytes() {
        let r = parse_readings(" 250.00, 7900, 8192, 45, 3, 100.00, 300.00 \n", 7).unwrap();
        assert_eq!(r.power_limit_w, Some(250.0));
        assert_eq!(r.free_bytes, Some(7900.0 * 1_048_576.0));
        assert_eq!(r.total_bytes, Some(8192.0 * 1_048_576.0));
        assert_eq!((r.temperature_c, r.utilization_pct), (Some(45.0), Some(3.0)));
        assert_eq!((r.min_limit_w, r.max_limit_w, r.time_ms), (Some(100.0), Some(300.0), 7));
        // a field the GPU does not report is none, and a query of it says so
        let r = parse_readings("[N/A], 7900, 8192, 45, [Not Supported], [N/A], [N/A]", 0).unwrap();
        assert_eq!(r.power_limit_w, None);
        assert!(r.of("gpu:power_limit", "G", "R").unwrap_err().to_string().contains("reports no value for `gpu:power_limit`"));
        assert_eq!(r.of("gpu:temperature_c", "G", "R").unwrap(), 45.0);
        assert!(r.of("gpu:fan", "G", "R").unwrap_err().to_string().contains("Unsupported read query"));
        assert!(parse_readings("250, 7900", 0).is_err());
    }

    #[test]
    fn nvidia_gpu_through_a_fake_nvidia_smi() {
        let (dir, program) = fake_nvidia_smi("ok", "220.00, 7900, 8192, 45, 3, 100.00, 300.00");
        let mut gpu = Nvidia { program: program.clone(), timeout: std::time::Duration::from_secs(5), uuid: "GPU-1".into() };
        assert_eq!(gpu.backend(), "cuda");
        assert_eq!(gpu.discover().unwrap(), ("NVIDIA Test GPU".to_string(), Some(3)));
        let r = gpu.read().unwrap();
        assert_eq!((r.power_limit_w, r.temperature_c), (Some(220.0), Some(45.0)));
        assert_eq!(gpu.power_limit_bounds().unwrap(), (Some(100.0), Some(300.0)));
        gpu.write_power_limit(180.0).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("limit.txt")).unwrap().trim(), "180");
        // the error of nvidia-smi comes back whole: a write it refuses, a GPU it does not find
        let refused = gpu.write_power_limit(350.0).unwrap_err().to_string();
        assert!(refused.contains("Insufficient Permissions"), "{refused}");
        let mut other = Nvidia { program, timeout: std::time::Duration::from_secs(5), uuid: "GPU-9".into() };
        let missing = other.read().unwrap_err().to_string();
        assert!(missing.contains("No device found for --id=GPU-9"), "{missing}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_command_that_does_not_end_is_killed() {
        let (dir, program) = fake_nvidia_smi("slow", "");
        let started = std::time::Instant::now();
        let err = run_command(&program, &["--id=GPU-1".into(), "--sleep".into()], std::time::Duration::from_millis(300))
            .unwrap_err()
            .to_string();
        assert!(err.contains("did not end within 300 ms"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
        let none = run_command("/nonexistent/nvidia-smi", &[], std::time::Duration::from_secs(1)).unwrap_err().to_string();
        assert!(none.contains("Cannot run /nonexistent/nvidia-smi"), "{none}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// On a machine with an NVIDIA GPU and its driver, the first GPU is read for real; elsewhere the test says so and
    /// passes, as no GPU can be read.
    #[test]
    fn a_real_nvidia_gpu_is_read_when_present() {
        let Ok(list) = run_command("nvidia-smi", &["--query-gpu=uuid".into(), "--format=csv,noheader".into()], std::time::Duration::from_secs(10)) else {
            eprintln!("no nvidia-smi on this machine: the real GPU is not read");
            return;
        };
        let Some(uuid) = list.lines().next().map(str::trim).filter(|u| !u.is_empty()) else {
            eprintln!("nvidia-smi lists no GPU: the real GPU is not read");
            return;
        };
        let mut gpu = Nvidia { program: "nvidia-smi".into(), timeout: std::time::Duration::from_secs(10), uuid: uuid.into() };
        let (name, ordinal) = gpu.discover().unwrap();
        let r = gpu.read().unwrap();
        assert!(!name.is_empty() && ordinal.is_some());
        assert!(r.total_bytes.is_some_and(|t| t > 0.0) && r.free_bytes.is_some_and(|f| f <= r.total_bytes.unwrap()));
        assert!(r.temperature_c.is_some_and(|t| (0.0..150.0).contains(&t)));
    }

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
