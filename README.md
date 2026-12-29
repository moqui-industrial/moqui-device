# Moqui Device

This `mr-moqui` branch targets [MR-Moqui master](https://github.com/moqui/mr-moqui).
Install `moqui-math` with this component; see [MR-Moqui setup](#mr-moqui-branch).
`mr-mantle` is optional and is needed only for the additional Mantle telemetry test fixture.

[![license](http://img.shields.io/badge/license-CC0%201.0%20Universal-blue.svg)](https://github.com/moqui/moqui-device/blob/master/LICENSE.md)

Moqui Device is a Moqui Framework component that provides a **complete, universal
data model for industrial device nodes and digital twins** — physical devices,
logical devices, device groups, subsystems, production cells, lines, and plant
nodes — as the dual of [moqui-math](https://github.com/moqui/moqui-math).
It models devices as digital twins, defines how to communicate with them
(fieldbus protocols, message brokers, REST gateways), and governs their behaviour
over time through a rule and configuration engine.

A math model cannot run without a device; a device cannot be meaningfully
described without modelling what it computes. `moqui-device` is the device half
of that pairing — the single, auditable source of truth for what a device *is*,
what it *runs*, and what it *did*.

## Trajectories and discrete-event systems

A device's behaviour over time can be described in two fundamental forms, and
the model covers both. A **trajectory** is a continuous path through a state
space; its states are transitory and constantly evolving, as with a robot arm
moving through space or a thermodynamic process following a temperature
profile. A **discrete-event system (DES)** instead evolves through a sequence of
state transitions fired by events or transition conditions. Its states are
stable and discrete: the system dwells in a state until the required condition
or event allows it to leave that state and enter the next one, as with a batch
advancing through its phases or an industrial bioprocess stepping between
operating states.

The distinction concerns state evolution, not an exclusive classification of
the physical device. Industrial systems are often hybrid: a DES orchestrates
stable operating modes while one or more trajectories describe the continuous
motion or process evolution performed inside a mode. The model therefore allows
StatusFlow-based discrete orchestration and mathematical trajectories to be
used together while preserving their different semantics.

The math/device duality captures the continuous case directly:
`moqui.math.Trajectory` describes the path, and `TrajectoryAxisBinding` maps its
axes (position, velocity, acceleration, jerk, snap) onto the concrete parameters
of the device that executes it — a servo axis or a temperature ramp alike. The
discrete case is captured by the device status flows (below), where state and
transition are the modelling primitives. The same component therefore lets you
model, command, log, and audit both how a device *moves* and how it *switches*.

## Contents

| Domain | Entities |
|---|---|
| Digital Twin | `Device`, `PhysicalDevice`, `DeviceGroup`, `DeviceGroupMember`, `DeviceContent`, `DeviceStats`, `DeviceLog` |
| Math Binding | `DeviceMathModel` — binds a `Device` to a `moqui.math.MathModel` for training, inference, simulation, or monitoring |
| Connectivity | `DeviceConnection` — driver types Modbus TCP, OPC UA, MQTT, EtherNet/IP, CANopen, PROFINET, BACnet/IP, KNXnet/IP, MTConnect, Logix CIP/EIP (on MR-Moqui, moqui-device-gateway runs Modbus TCP, OPC UA, MQTT, EtherNet/IP and EtherCAT; moqui-device itself writes files and SFTP) |
| Requests | `DeviceRequest`, `DeviceRequestItem` — Read, Write, ConfigWrite, Subscribe (Event / StateChange / Cyclic), Unsubscribe, ContentTransfer, Browse, Discovery |
| Configuration | `DeviceConfig` + `Parameter` — reusable atomic recipes, drive macros, tuning profiles, startup profiles, safety baselines, and configuration artifacts |
| Rules | `DeviceRuleSet`, `DeviceRule` — ordered production cycles, batch procedures, commissioning plans, validation sequences, and recovery procedures scoped to a root `Device` |
| FSM definition (moqui-framework `BasicEntities.xml`) | `StatusType`, `StatusItem`, `StatusFlow`, `StatusFlowItem`, `StatusFlowTransition` — data-driven definition of the finite state machines that govern device behaviour |
| Trajectory Binding | `TrajectoryAxisBinding` — maps `moqui.math.Trajectory` axes to device parameters (position, velocity, acceleration, jerk, snap) |
| Dashboards | `DeviceDashboard` |

### Device-level and parameter-level logs

`DeviceLog` and `ParameterLog` represent different scopes, independently from
whether a payload is numeric, textual, or enumerated. In the `moqui-plc`
`LogEvent` transport contract, `loggerName` is the exact owning
`Device.deviceId`. An empty `source` denotes a device-level event stored in
`DeviceLog`; a non-empty `source` is the exact, pre-existing
`Parameter.parameterId` and is stored in `ParameterLog`. Descriptive
`deviceName` and `parameterName` values are not persistent keys, and the gateway
must neither concatenate logger fields nor create missing Parameters from an
inbound log.

### Device status flows, and why automation reduces to FSMs

Two built-in status flows are provided as seed data:

- **DeviceBasicStatusFlow** — `Disabled → Standstill → Homing / Run / SynchronizedRun → Stopping → ErrorStop`
- **DeviceAdvancedStatusFlow** — adds `OperationInhibited` and `EmergencyStop`

Both follow the IEC 61131-3 / PLCopen Motion Control state-machine conventions.
These status flows are not only documentation: combined with the device model
they are the source from which [moqui-plc](https://github.com/moqui/moqui-plc)
generates the FSM logic that runs on the controller, defined data-driven through
the `StatusType`, `StatusItem`, `StatusFlow`, `StatusFlowItem`, and
`StatusFlowTransition` entities of moqui-framework's `BasicEntities.xml`.

The architectural reason this works is worth stating, because it is the central
design choice of the whole stack. The reusable components — `Actuator`,
`ActuatorGroup`, `Axis`, `AxisGroup`, `SignalMgmt` — form a **Hardware
Abstraction Layer**. Once the messy device-level detail (handshakes, motion
function blocks, signal conditioning) is hidden behind that HAL, the *behaviour*
of a machine or process can be expressed as a **finite state machine**: a small
set of states, a set of input and output symbols, and the transition and output
functions between them.

This is not a loose analogy. An FSM is a precise mathematical object — the
ordered quintuple (input alphabet, output alphabet, set of states, next-state
function, output function) familiar from logic-network and automata theory.
Expressing automation problems in this form gives them a **solid mathematical
basis**: the model is finite, enumerable, and analysable. Bringing this
hardware-design discipline — the methods of synchronous logic networks — into the
software layer is what makes the approach valuable beyond convenience. Because the
state space and transitions are explicit and finite, the generated code can be
**tested and validated as a mathematical object**: every state reachable, every
transition exercised, every output checked against the specification. The model
that defines the FSM is the same model against which its test suite is built.

The two flows above are the built-in starting points; real machines extend and
compose them, and the HAL keeps even complex coordinated systems expressible as
FSMs over abstracted components rather than as ad hoc procedural code.

### Device type taxonomy

`DeviceData.xml` contains an extensive taxonomy of device types aligned with
MTConnect, ISO 9787, and ISO 8373: controllers (PLC, PAC, CNC, motion, robot),
drives, sensors, actuators, RFID, network devices, IoT gateways, computing
servers (GPU, HPC, twin servers), and device group types for clusters,
manufacturing cells, HVAC, and conveyor systems.

## Recipes, batch management, and system engineering

Industrial configuration is not just a list of editable values. In a real plant,
some information is part of the machine model and must be authored only by
trusted seed data, engineers, administrators, or AI-assisted technical tools:
physical devices, device groups, group membership, parameter definitions, register
metadata, serial numbers, UUIDs, hashes, hardware mappings, and safety limits.

The operator-facing layer is different. Operators and production engineers work
with recipes, cycles, phases, checks, and parameter values. `moqui-device`
therefore separates the **technical definition** of a machine from the
**operational rule set** that applies recipes to that machine.

The key entities are:

| Entity | Plain meaning | Typical industrial analogy |
|---|---|---|
| `ParameterDef` | Definition of one parameter: name, type, unit, bounds, meaning, register semantics | One field in a PLC recipe definition or drive parameter/register list |
| `DeviceConfig` + `Parameter` | Reusable atomic recipe/configuration/macro | One Codesys recipe, one ABB drive macro, one tuning profile, one startup/safety baseline |
| `DeviceRule` | One operation that applies, checks, asserts, suggests, or validates one `DeviceConfig` against one target device | Load one recipe into one device; compare expected values; detect drift |
| `DeviceRuleSet` | Ordered production/batch/system-engineering plan anchored to one root `Device` | Production cycle, batch procedure, commissioning sequence, startup plan, validation procedure |
| `Device` + `Parameter` | Live/materialized values on one device or system node | PLC global variables after recipe load; actual drive parameters after tuning |
| `PhysicalDevice` | Hardware identity attached to a `Device` | Real drive, PLC, instrument, gateway, serial-numbered machine |
| `DeviceGroup` + `DeviceGroupMember` | System-engineering grouping of devices | HVAC subsystem, compressor rack, cell, line, plant area |

Multi-step and multi-device composition is modeled through `DeviceRuleSet` and `DeviceRule.priority`.

### `DeviceConfig` is the atomic recipe; `Device + Parameter` is the live state

A `DeviceConfig` is a reusable configuration artifact. It may contain parameter
values through `Parameter.deviceConfigId`, and it may also refer to a control
method or a trajectory. It is therefore more general than a scalar PLC recipe: it
can describe values to load, the control method to use, and the trajectory or
profile to execute.

A `Device` has its own `Parameter` rows through `Parameter.deviceId`. Those rows
represent the values that are actually present, loaded, measured, materialized,
or maintained for that specific device or system node. A device may initially
receive its values from a `DeviceConfig`, but the two are not the same thing.
After the load operation, device values may diverge because of manual HMI changes,
service tuning, emergency intervention, automatic adaptation, or maintenance.

For example, an ABB ACH580 drive macro may declare:

```text
DeviceConfig: ACH580_COMPRESSOR_MACRO_V1
  maxSpeed = 50 Hz
  accelTime = 30 s
  decelTime = 30 s
```

When this macro is loaded into `COMP_17_DRIVE`, the drive receives live values:

```text
Device: COMP_17_DRIVE
  maxSpeed = 50 Hz
  accelTime = 30 s
  decelTime = 30 s
```

Later a technician may reduce the maximum speed directly on the drive or HMI:

```text
Device: COMP_17_DRIVE
  maxSpeed = 45 Hz
```

The original `DeviceConfig` still says `50 Hz`; the live `Device` state now says
`45 Hz`. This difference is intentional and useful: a later `DeviceRule` can
check compliance, report drift, or suggest restoring the expected value.

### `PhysicalDevice` contains hardware identity

`Device` is the operational digital-twin node. It may represent a physical device,
a logical device, a device group, a subsystem, a cell, a line, or a plant node.
For this reason hardware identity fields do not belong to `Device`.

Serial number, UUID, hardware hash, firmware version, vendor, model and similar
nameplate data belong to `PhysicalDevice`, because they identify the real
hardware asset. A `DeviceGroup` does not have one physical serial number; it has
members that may each have their own `PhysicalDevice` identity.

### `DeviceRuleSet.deviceId` defines the root scope

`DeviceRuleSet` is the main composition mechanism for batch management and system
engineering. It replaces the need for a separate static configuration-set layer.

Every `DeviceRuleSet` is anchored to one root `Device` through
`DeviceRuleSet.deviceId`:

```text
DeviceRuleSet: COMP01_DRIVE_PRODUCTION_CYCLE
  root deviceId = COMP01_ACH580_DRIVE
```

or:

```text
DeviceRuleSet: CELL01_HVAC_PRODUCTION_CYCLE
  root deviceId = CELL01_HVAC_GROUP
```

The root controls what the rules inside the set are allowed to target.

If the root is a physical/logical device, every `DeviceRule.deviceId` in the set
must target that same device:

```text
DeviceRuleSet: COMP01_DRIVE_PRODUCTION_CYCLE
  root deviceId = COMP01_ACH580_DRIVE

priority 10:
  target deviceId = COMP01_ACH580_DRIVE
  apply          = ACH580_SAFE_LIMITS

priority 20:
  target deviceId = COMP01_ACH580_DRIVE
  apply          = ACH580_STARTUP

priority 30:
  target deviceId = COMP01_ACH580_DRIVE
  apply          = ACH580_RUN
```

If the root is a device group or system node, each `DeviceRule.deviceId` must
target the root itself or a member device within that group, including nested
members where recursive group expansion is implemented:

```text
DeviceRuleSet: CELL01_HVAC_PRODUCTION_CYCLE
  root deviceId = CELL01_HVAC_GROUP

priority 10:
  target deviceId = COMPRESSOR_DRIVE_01
  apply          = COMPRESSOR_SAFE_LIMITS

priority 10:
  target deviceId = CONDENSER_FAN_01
  apply          = CONDENSER_SAFE_LIMITS

priority 10:
  target deviceId = AHU_FAN_01
  apply          = AHU_SAFE_LIMITS

priority 20:
  target deviceId = COMPRESSOR_DRIVE_01
  apply          = COMPRESSOR_STARTUP

priority 20:
  target deviceId = AHU_FAN_01
  apply          = AHU_STARTUP

priority 30:
  target deviceId = COMPRESSOR_DRIVE_01
  apply          = COMPRESSOR_RUN

priority 30:
  target deviceId = AHU_FAN_01
  apply          = AHU_RUN
```

This prevents a cycle for one machine, cell or plant area from accidentally
operating on devices outside its root scope.

### `DeviceRule.priority` is the system-engineering phase

A `DeviceRule` always operates on one `DeviceConfig`. Multiple rules inside a
`DeviceRuleSet` compose a production cycle, commissioning sequence, validation
procedure, or recovery procedure.

Rules with the same priority belong to the same logical phase. Increasing
priority values represent progression through commissioning, startup, production
phases, batch phases, subsystem configuration, validation, compliance checking,
recovery, or shutdown.

```text
priority 10 = safety baseline
priority 20 = startup
priority 30 = production run
priority 40 = compliance check
```

This is the central batch-management distinction:

```text
DeviceConfig
  = one reusable atomic recipe/macro/profile

DeviceRule
  = one operation applying/checking that recipe against one target

DeviceRuleSet
  = ordered plan that composes many operations under one root device/group
```

The model therefore keeps recipe logic separate from equipment control while
still making the execution plan explicit, scoped, auditable and suitable for
system engineering.


## The Devices app

IronStone Devices, at `/qapps/Devices` beside the BOSS apps, is the user interface of this
component on MR-Moqui: devices and groups with their members, parameters, files and
current process and task; configurations; processes and their tasks. An operator applies
a task, exports a process recipe, synchronizes parameters and transfers files from a
device's header. It replaces the device screens of the Java SimpleScreens fork, without
their Grafana panels, and needs neither Mantle nor mr-boss.

| Path | Contents |
| --- | --- |
| `screen/Devices.xml`, `screen/Devices/` | The app's screens; `template/DevicesParts.xml` holds their shared transitions and the record header |
| `service/moqui/device/DeviceAppServices.xml`, `DevicesApp.js` | The services the screens call, each checking the user's permission |
| `data/DevicesAppData.xml` | The permissions `DEVICE_VIEW`, `DEVICE_EDIT`, `DEVICE_OPERATE`, the groups `DEVICES`, `DEVICES_ENGINEER`, `DEVICES_OPERATOR` and the root's grant |
| `data/HVACDemoSeriesData.xml`, `service/moqui/device/DeviceDemoServices.xml` | The HVAC demo's last 7 days of readings and events for the Observability tab (demo data; `load#HvacDemoSeries refresh=true` writes them again from now) |
| `test/Devices/`, `test/client/Devices/`, `test/acceptance/Devices/` | Access, rules and screen specs; the golden-path walk; the terminal sweep |

A user needs the `DEVICES` group to open it; `DEVICES_ENGINEER` edits the model and
`DEVICES_OPERATOR` runs requests on the plant. The design is
[plan/design-devices.md](plan/design-devices.md), the record of what was built
[plan/impl-devices.md](plan/impl-devices.md).

## Math–Device duality

`moqui.device` and `moqui.math` are two complementary faces of one problem. The
binding entity `DeviceMathModel` connects them so the *same* governance machinery
— config history, rule evaluation, audit log, effective dating — serves a PLC
moving a servo and a GPU cluster training a transformer, unchanged. The only knob
that differs is the device type. This is the part general MLOps tooling lacks:
those tools come from the software side and treat the device as a deployment
detail; here it is co-primary.

## Services

The services are in three files, plus the planner:

| File | Content |
|---|---|
| `DeviceServices.xml` | The Groovy services; the recipe export, the file transfer and the trajectory export |
| `DeviceAcquisitionServices.xml` | The gateway scope, the restart of subscriptions, the storage of the values a driver read or received, and its notices |
| `TrajectoryPlannerServices.xml` | The robot arm planner and OpenVLA |

| Service | Description |
|---|---|
| `DeviceServices.run#DeviceRequest` | Runs a `DeviceRequest` with the service in its `runServiceName` |
| `DeviceServices.run#DeviceRequestGroup` | Runs all requests in a named group; designed to be called as a scheduled service |
| `DeviceServices.run#DeviceRequestInternal` | The interface a driver component implements: `run#DeviceGatewayRequest` of moqui-device-gateway on MR-Moqui, `run#Plc4jRequest` of moqui-plc4j on Java |
| `DeviceServices.send#DeviceNotification` | Notifies the holders of `DEVICE_NOTIFY` about an event of a device |
| `DeviceServices.apply#DeviceConfig` | Copies the declared values of a `DeviceConfig` to the parameters of a device |
| `DeviceServices.export#DeviceConfig` | Renders the recipe of a `DeviceRuleSet` (`get#DeviceConfigExportFiles`) and writes the files to the device |
| `DeviceServices.transfer#DeviceContent` | Writes the file of a `DeviceContent` to a `file:` or `sftp://` destination |
| `DeviceServices.export#Trajectory` | Publishes the waypoints of a planned trajectory as one MQTT message, through `run#DeviceRequest` |
| `DeviceAcquisitionServices.store#Samples`, `store#LogSamples` | Store the values a driver read or received in `Parameter`, `ParameterLog` or `DeviceLog` |
| `DeviceAcquisitionServices.start#Subscriptions` | Keeps the subscriptions and polling of this gateway running, after a restart and after a fault |
| `DeviceAcquisitionServices.get#GatewayScope`, `get#StartupSubscriptions` | The devices this gateway serves and the subscriptions and polling of their controllers |
| `ComputeServices.run#ComputeRequest` | The driver of a simulated accelerator, for tests and demos: discovery, readings of power limit, memory, temperature and use, and the write of the requested power limit to a device a preparation holds |
| `ComputeServices.run#NvidiaRequest` | The driver of an NVIDIA GPU, found by the `uuid` of its `PhysicalDevice`: the same requests through `nvidia-smi` (`moqui-device@nvidia-smi`, within `nvidia-smi-timeout-ms`); a power limit outside the bounds the GPU reports is refused before it is sent, and a machine without the NVIDIA driver gives an error, never the simulated values |
| `ComputeServices.run#PreparedMathModel` | Holds a device by its status, applies the configuration of a rule set, runs a math model on the resource it describes, and restores the configuration |
| `ComputeServices.claim#ComputeDevice`, `release#ComputeDevice`, `reconcile#ComputeDevice` | Take a device at standstill to `DbsRun` under the lock of its row, put it back, or put back one left in `DbsErrorStop` or held by a stopped preparation. Each claim and reconciliation takes the next `Device.claimGeneration`, a fencing token: writes (`apply#ClaimedDeviceConfig`, `restore#ClaimedParameters`), synchronizations, driver requests and the release carry it, and one of an older generation is refused (`DEVICE_CLAIM_STALE`). Requests to one device run one at a time in the driver, so a command already sent ends before the next is checked |
| `TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner` | Plans TCP waypoints with the ONNX model of a `MathModel` and persists the trajectory |
| `TrajectoryPlannerServices.run#OpenVla`, `run#OpenVlaGrounding` | Send a device image and an instruction to OpenVLA; locate an object, optionally saved as vectors |

All the names are in the package `moqui.device`. The services are ported from
the Groovy version (branch `main`), in the mr-moqui and mr-mantle style: the XML
Actions stay XML Actions with JavaScript expressions, and the logic of the
Groovy scripts is in the JavaScript library `service/moqui/device/Devices.js`
(notifications, `apply#DeviceConfig`, the recipe files, the file transfer), which
each service calls with `execute(operation, context)` as the Mantle libraries are
called. The Groovy class `TrajectoryGenerator` of the trajectory planner is the
Rust tool `TrajectoryGenerator` (`src/trajectory.rs`).
[SERVICE-PORT.md](SERVICE-PORT.md) lists the differences.

### Who calls whom

```
DeviceServices.run#DeviceRequest(requestName)              loads request, device, connection, items
  └─ request.runServiceName                                an implementation of run#DeviceRequestInternal,
       e.g. moqui.device.gateway.DeviceGatewayServices      in the driver component
            .run#DeviceGatewayRequest
         ├─ a read: values ──────────────────────────────► DeviceAcquisitionServices.store#Samples
         └─ a subscription: values, later, from the driver ► DeviceAcquisitionServices.store#Samples / store#LogSamples
                                                              └─ after#Samples (SECAs); notify#InboundState on long failures
  └─ a subscription, polling or unsubscribe: DeviceAcquisitionServices.record#SubscriptionState

ServiceJob start_DeviceGatewaySubscriptions (every minute)
  └─ DeviceAcquisitionServices.start#Subscriptions
       ├─ get#StartupSubscriptions → get#GatewayScope
       └─ DeviceServices.run#DeviceRequest for each        running: unchanged; stopped by a fault: started again

DeviceServices.export#DeviceConfig / transfer#DeviceContent   no driver: files through mr-moqui
  └─ get#DeviceConfigExportFiles or get#DeviceContentTransferFiles, then Devices.js transferFiles
       file: → resource facade, sftp:// → SftpClient
```

This component never names a driver service. A `DeviceRequest` names the service
that runs it in `runServiceName`, as the requests of moqui-plc4j named
`moqui.plc4j.Plc4jServices.run#Plc4jRequest`; the driver component sets it in its
own data, and calls back the store services of this component with what it reads.
The persistence (the role of `Plc4jUtil.createOrUpdateBulk`) is here. Retrying a
write whose outcome is uncertain is the caller's decision.

### Values, polling and subscriptions

A request acquires values in one of three ways, by its `requestTypeEnumId`:

| Request | Acquisition |
|---|---|
| `DrtRead` | One read, when it is run: from a screen, a job or an event |
| `DrtRead` with `pollingInterval` | Polling: the driver reads every `pollingInterval` milliseconds until a `DrtUnsubscribe`. For protocols that cannot subscribe (Modbus TCP, EtherNet/IP, EtherCAT), and the usual acquisition on OPC UA |
| `DrtStateChange`, `DrtCyclic`, `DrtEvent`, `DrtSubscribe` | A subscription: the device sends the values on a change, every `pollingInterval`, or as events (the subscription types of PLC4X; `DrtSubscribe` is the default of the protocol). MQTT is only subscribed: a `DrtRead` or a `DrtCyclic` on MQTT is an error |

A polling cycle is no service call and no scheduled job: the driver reads in its
own task and hands the values to `store#Samples` in batches. The framework needs no
high-frequency scheduler for it.

`DrpLogging` requests write `ParameterLog` rows; the others update the current
`Parameter` values, writing only the last value of each parameter of a batch. A
current value equal to the stored one (within the `tolerance` of its request item)
is not written. The comparison uses the `Parameter` of the entity cache, so a
polling cycle whose values did not change reads no Parameter from the database; only
the Parameters that change are read again, locked, and written. The cache is
cleared by every write through the Entity Engine, which is enough on one node.
`store#LogSamples` stores PLC log events: an event with a `source` becomes a
`ParameterLog` of that Parameter, an event without one a `DeviceLog`. An event may
name the request's device, an alive member of the groups that device heads
(recursively), or an alive device of a group in which that device is the alive
process PLC (`DgmpProcessPLC`): a PLC logs for the pumps and valves it controls.
Any other device is refused. Use
`after#Samples` for failure-isolated after-store SECAs; it runs only for a batch that
wrote at least one row, so an unchanged polling cycle calls no service.

| Setting (`<moqui-device>` in `MoquiConf.xml`; environment `moqui_conf__moqui_device__<name>`) | Default | Use |
|---|---|---|
| `gateway-device-id` | empty | The gateway Device this instance is: a `PhysicalDevice` and a `DgmpEdgeGateway` member of its DeviceGroups. Set: the subscriptions of the controllers in its scope are started, and a request for a device outside its scope is refused. Empty: nothing is started and no scope is checked |
| `gateway-restore-subscriptions` | `true` | `false` on an instance that must not start the subscriptions |
| `config-export-location`, `config-export-location-2` | empty | Where `export#DeviceConfig` writes a recipe when its request has no connection |

MR-Moqui has no startup hook, so the service job `start_DeviceGatewaySubscriptions`
calls `start#Subscriptions` every minute. Each run looks up again every active
`DrtSubscribe`, `DrtEvent`, `DrtStateChange` and `DrtCyclic` request, and every
`DrtRead` with a `pollingInterval`, of the controllers in the scope of
`moqui-device@gateway-device-id`, and asks `run#DeviceRequest` for each: one that runs
answers `unchanged`, one that does not (after a restart, or when its connection
was lost) is started. A failed start is tried again without limit: after
`retryDelayMillis` (1 minute), then after twice the previous wait, up to
`maxRetryDelayMillis` (15 minutes). After `notifyAfterAttempts` (3) failures in a
row the users are notified once; a device off for maintenance is acquired again
as soon as it answers. A request stopped by an explicit `DrtUnsubscribe` stays
stopped until it is subscribed again. The state is per process: each instance
keeps its own subscriptions.

### Notifications

`send#DeviceNotification` follows the Mantle pattern: the message holds
`deviceId`, `deviceName`, `requestName`, `eventType`, `title` and `text`, the
`Device` is the record, and the topic gives the type, the alert, the inbox and
the title. The recipients are the members of the user groups with the
permission `DEVICE_NOTIFY` (ADMIN in the seed data), besides the sender, and
the topic's subscribers. A notice that fails is logged and does not fail the
caller. It is for work no caller sees: the values of a subscription that are not
stored (`DeviceInboundFailed`) and stored again (`DeviceInboundRecovered`). A
service called from a screen or a job, such as a write or a recipe export,
returns its error to the caller instead; a scheduled job can also notify its
result through the `topic` of its `ServiceJob`.

### Device content transfer

Only mr-moqui moves files; a PLC does not. `transfer#DeviceContent` writes the
file of a `DeviceContent` (CNC program, part program, G-Code, firmware) to a
device:

```
moqui.device.DeviceServices.transfer#DeviceContent
    requestName     = VIRTUAL_PLC_01_TransferContent
    deviceContentId = <the DeviceContent to send>
```

It reads the file from `DeviceContent.contentLocation` through the resource
facade and writes it to the destination of the `DrtContentTransfer` request; the
content must belong to the device of the request. The destination is the
`transportConfig` of the request's `DeviceConnection`:

- `file:/mnt/cnc-share/programs`, written through the resource facade;
- `sftp://cnc1.factory.local:22/programs`, written with the framework's
  `SftpClient`. The user is `DeviceConnection.username` and `password`, stored
  encrypted: the user installed on the PLC and replicated in Moqui. The options
  `usernameEnv` and `passwordEnv` name an environment variable or property
  instead, and `private-key-file` replaces the password. `host-key-fingerprint`
  (`SHA256:...`, required) goes in `DeviceConnection.options` or the query of
  the destination. A `username` or `password` option is refused. Read the
  fingerprint with `ssh-keyscan -t ed25519 host | ssh-keygen -lf -`.

`DeviceTestData.xml` ships `VIRTUAL_PLC_01_TransferContent` and
`DG_EDGE_01_TransferContent`. The [Devices app](#the-devices-app) finds these
requests by name: `{deviceId}_TransferContent`, and likewise
`{deviceId}_ExportProcess` for the recipe export and `{deviceId}_SyncParameters`
for the parameter write.

### Recipe export

`export#DeviceConfig` extracts the recipe of a `DeviceRuleSet` from
`DeviceRule`, `DeviceConfig` and `Parameter` and writes the files to the device,
so that it can work on its recipes offline. The destination is the
`DeviceConnection` of the request (its `transportConfig`, `file:` or `sftp://`,
and its options, as for a content transfer); without a connection, the
settings `moqui-device@config-export-location` and, when set,
`@config-export-location-2`:

```
moqui.device.DeviceServices.export#DeviceConfig
    requestName     = VIRTUAL_PLC_01_ExportProcess
    deviceRuleSetId = <the DeviceRuleSet>
    deviceId        = <optional, only the rules of this device>
```

`get#DeviceConfigExportFiles` writes one file per `DeviceRule.priority`, in the
CODESYS txt-recipe format, named `ruleSetName_pNN.txt`, with one `name:=value`
line per `Parameter` of the rule's `DeviceConfig` and, when the configuration has
a trajectory, the `Trajectory.points[i]...` lines of its `TrajectoryPoint`
records. A transfer is all or nothing: when a file fails at any destination,
every file the export wrote, at every destination, is deleted, and the service
fails with `status` `failed`. A device never finds part of a recipe set.

## Service layer — Python ecosystem via moqui-jep

`moqui.device` follows the same philosophy as `moqui.math`: it defines entities,
seed data, and the service interfaces only. Driver implementations that
communicate with physical devices over fieldbus protocols (Modbus, OPC UA,
EtherNet/IP, CANopen, etc.) are provided by separate components such as
**moqui-plc4j** (Apache PLC4X, JVM) or Python libraries (python-opcua, pymodbus,
python-snap7, etc.) embedded via **moqui-jep** in the Java ecosystem. On MR-Moqui
the protocol drivers are the Rust services of **moqui-device-gateway**; control
algorithms and model inference use Rust/JavaScript services or external providers.

## Example service: 6-DOF TCP waypoint planning

`moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner` runs the
ONNX model of a `MathModel` (its `MathModelDefContent` of type `MmCntOnnx`) and
persists the six-dimensional TCP poses `[X,Y,Z,A,B,C]` in the math model. The
model takes `[tcp_start(6) || tcp_goal(6)]` as a float `[1,12]` input and gives
N waypoints of six values, flat, in its first output. The inference runs in the
Moqui process with ONNX Runtime, through the Rust tool `TrajectoryGenerator`; it
is the optional `onnx` feature of the crate (see
[Trajectory planning on MR-Moqui](#trajectory-planning-on-mr-moqui)). These
examples do not establish collision avoidance, kinematic feasibility or physical
execution by a PLC.

`scripts/train_robot_arm_trajectory_planner.py` trains and exports the ONNX model
`data/ml/trajectory_planner.onnx`; the same file runs with DJL on the `main`
branch and with ONNX Runtime here.

### Data modelling

The service writes to the following entity chain on every successful call:

```
MathModelDef ──► MathModel ──► MathModelRun ──► MathModelPerf
                                   │
                                   └──► MathModelData (3 rows)
                                            │
                         ┌──────────────────┼──────────────────────┐
                         ▼                  ▼                      ▼
               ApproximatedFunction     Vector (tcp_start)    Vector (tcp_goal)
                     │
          ┌──────────┼──────────────┐
          ▼          ▼              ▼
    ParametricPath  Trajectory  ApproximatedFunctionSample (×10)
                                        │
                          ┌─────────────┴──────────────┐
                          ▼                             ▼
                  ParametricPathPoint            TrajectoryPoint
                  (path geometry)             (time offset ms)
                          │
                          ▼
                    Vector + VectorComponent (×6, TCP pose coordinates)
```

| Entity | Role |
|---|---|
| `MathModelDef` (`TrjPlannerMlp6Dof`) | Blueprint: model type, service name, version |
| `MathModel` (`TrjPlannerMlp6DofV1`) | Versioned production instance; governed by `MathModelStatusFlow` |
| `MathModelDefContent` | Points to the ONNX file via `component://moqui-device/data/ml/trajectory_planner.onnx` |
| `MathModelRun` | Execution record storing input parameters as JSON and output summary; datasource configuration governs transaction isolation |
| `MathModelPerf` | Performance counters: `totalDurationSec` (end-to-end), `inferenceLatencyMicros` (native inference, provider call or explicit demo generation), `throughputSamplesSec` |
| `MathModelData` | Three rows per run: output `ApproximatedFunction` + input `Vector` for startPose and goalPose |
| `ApproximatedFunction` | The trajectory container; `vectorSpaceEnumId = EngTcpPose6Dof` (tool center point pose space) |
| `ParametricPath` | Path-level metadata; `profileEnumId = PppfTrajectoryProfile` |
| `Trajectory` | Time-tagged motion; `controlMethodEnumId = PtcmNNControl` |
| `ApproximatedFunctionSample` (×10) | One per waypoint (WP0000–WP0009); start, waypoint, end type |
| `ParametricPathPoint` (×10) | Path geometry for each sample |
| `TrajectoryPoint` (×10) | Absolute time offset in whole microseconds, `t_i = round(i·D/(N−1))` over the movement duration `durationMicros` (default 1 s), from `get#WaypointTimes` |
| `Vector` + `VectorComponent` | Per-waypoint 6-DOF TCP pose vector; plus separate vectors for startPose and goalPose |

### Model lifecycle tracking

The `MathModel` lifecycle is governed by `MathModelStatusFlow`
(`Draft → Validation → Production → Archived`). Every inference call creates a
`MathModelRun` record that captures:

- `startTime` / `endDate` — wall-clock span
- `parameters` — JSON snapshot of the start and goal poses
- `results` — JSON summary (`approximatedFunctionId`, `waypointCount`)
- `hasError` / `errors` — error fields updated before propagating an inference failure; normal transaction rollback still applies
- `approximatedFunctionId` — direct FK to the output trajectory

`MathModelPerf` records two timing levels: `totalDurationSec` covers the full
service call including entity persistence; `inferenceLatencyMicros` covers the native
load/inference, provider call or demo generation. Neither timing field establishes
a hard real-time control cycle budget.

The `MathModelData` snowflake table links the run to all mathematical objects it
produced or consumed, enabling complete data lineage: given a `MathModelRun` it
is possible to reconstruct exactly which model version, which inputs, and which
output trajectory were involved.

### Extending to real servo drives with TrajectoryAxisBinding

The `moqui.math.Trajectory` computed above is a **mathematical object** — a
sequence of 6-DOF TCP-pose waypoints. To **execute** it on a physical robot
arm the waypoints must be mapped to the parameters of real servo drives or a
motion controller. That bridge is `TrajectoryAxisBinding`:

```
ApproximatedFunction ──► TrajectoryAxisBinding
                              │   (per axis / per device)
                              ├── approximatedFunctionId  (FK → Trajectory)
                              ├── axisName                (e.g. "J1" … "J6")
                              ├── deviceId                (FK → Device / servo drive)
                              ├── pointParameterDefId     (position setpoint parameter)
                              ├── velocityParameterDefId  (velocity feed-forward)
                              ├── accelerationParameterDefId
                              ├── jerkParameterDefId
                              └── snapParameterDefId
```

Each row binds one axis of the mathematical trajectory to one device parameter
definition. Once the binding is in place it becomes possible to:

- **Validate kinematic limits before execution**: retrieve the `ParameterDef`
  records identified by `pointParameterDefId` / `velocityParameterDefId` /
  `accelerationParameterDefId` and compare each `VectorComponent` value against
  the drive's configured min/max bounds. Any waypoint that violates a limit can be
  flagged before a single motion command is issued.
- **Dispatch the trajectory to the drive**: call `export#Trajectory` (ephemeral
  bulk path) or `export#DeviceConfig` (persistent recipe path). `export#Trajectory`
  reads the `ApproximatedFunctionSample` / `VectorComponent` chain directly and
  publishes a structured per-axis JSON payload over MQTT (through
  `moqui-device-gateway`) to `MqttParameterSub` on the controller. `export#DeviceConfig` serialises parameters
  as a Codesys txt recipe that the PLC recipe FB loads from the filesystem.
- **Close the feedback loop**: bind the velocity and acceleration derivatives
  to feed-forward parameters of the drive, reducing tracking error without
  requiring explicit PID tuning changes. `moqui.math.MathServices.derive#ApproximatedFunction`
  computes them from the waypoints and `TrajectoryPoint.pointTimeOffsetMicros`, per
  second, and with `persist=true` writes each as an `ApproximatedFunction` linked to
  the trajectory (moqui-math `docs/SampledFunctions.md`). The X, Y, Z velocities are
  those of the tool; the rates of the angles A, B, C are not its angular velocity.

The `TrajectoryAxisBinding` entity uses `use="configuration"` with
`enable-audit-log="true"`, so every change to axis assignments is audited and
effective-dated — essential when certifying motion programs for safety-critical
machinery.

### Dispatching the computed trajectory — export#Trajectory

In the Java version `export#Trajectory` sent the waypoints to the Camel gateway over REST; on this branch
`DeviceServices.export#Trajectory` publishes them through `run#DeviceRequest`, on the MQTT driver named by the
request's `runServiceName` (moqui-device-gateway sets it in its data).

`TrajectoryPlannerData.xml` ships minimal seed data to test the ephemeral dispatch
path end-to-end:

| Record | Key |
|---|---|
| `Device` | `deviceId = moqui-device-gateway1` |
| `DeviceRequest` | `requestName = ROBOT_ARM_TRAJECTORY_EXPORT` |

The `DeviceRequest` is an MQTT write without items, on the broker of
`moqui-device@broker-uri`; `query` is the topic (`moqui/robot/arm1/trajectory`).

To dispatch after planning:

```
moqui.device.DeviceServices.export#Trajectory
    approximatedFunctionId = <output of run#RobotArmTrajectoryPlanner>
    requestName            = ROBOT_ARM_TRAJECTORY_EXPORT
```

The service reads the `ApproximatedFunctionSample` / `VectorComponent` chain directly
(no `DeviceRequestItem` or `Parameter` records required) and publishes the
following JSON on the topic:

```json
{
  "approximatedFunctionId": "100000",
  "waypointCount": 10,
  "mqttTopic": "moqui/robot/arm1/trajectory",
  "axes": {
    "J1": [0.10, 0.18, …],
    "J2": [0.00, 0.05, …],
    "J3": […], "J4": […], "J5": […], "J6": […]
  }
}
```

`MqttParameterSub` on the PLC receives it and passes each key/value pair to `JsonToParametersMapper`, which
maps `"J1"`…`"J6"` array values to the controller's trajectory buffer.

For the **persistent recipe path** use `export#DeviceConfig` instead: store
waypoints as `DeviceConfig/Parameter` entries under a `DeviceRuleSet`, then call
`export#DeviceConfig` to serialise them as a Codesys txt recipe that the PLC
recipe FB loads autonomously from the filesystem.

## Example service: OpenVLA action and visual grounding

`moqui.device.TrajectoryPlannerServices` also exposes two OpenVLA-oriented helper
services designed to bridge Moqui `Device` / `DeviceContent` image records with
external vision-language-action inference endpoints:

- `run#OpenVla`
- `run#OpenVlaGrounding`

Both services resolve an image from `DeviceContent` associated with a `Device`,
encode it as base64 through the Moqui resource system (`TrajectoryGenerator.imageBase64`), and delegate
the real HTTP call to `call#OpenVla` or `call#OpenVlaGrounding`, a JSON POST with MR-Moqui's REST client.
The `apiKey` goes in the query of the endpoint, as in the Groovy version. This keeps the transport contract
explicit while still letting Moqui validate device/image ownership before any
remote inference call is made.

### `run#OpenVla`

`run#OpenVla` targets the `/act` endpoint of an OpenVLA-compatible service. It
returns the predicted continuous action vector together with the model metadata.
This is the direct VLA path for robot control scenarios where the remote service
already knows how to convert the RGB scene and instruction into action-space
values.

### `run#OpenVlaGrounding`

`run#OpenVlaGrounding` targets a `/ground` endpoint and is intended for the
intermediate perception step: identify an object or region in the image and
return reusable geometric data to the Moqui model.

Returned outputs:

- `boundingBox` — `[xMin, yMin, xMax, yMax]` in image pixel coordinates
- `center` — `[x, y]` in image pixel coordinates
- `targetPose` — optional target pose vector produced by the remote service
- `goalPose` — alias of `targetPose`, ready to pass to `run#RobotArmTrajectoryPlanner`
- `objectLabel`, `confidence`, `coordinateSystem`, `modelId`

When `saveResult = true`, the service also persists the result into
`moqui.math.Vector` / `VectorComponent` so the grounding output can be reused in
later steps or audited independently from the original inference response:

- `boundingBoxMinVectorId`
- `boundingBoxMaxVectorId`
- `centerVectorId`
- `targetPoseVectorId`

This means the same grounding result can be:

- consumed immediately in-memory by a caller
- stored in the mathematical model for later reuse
- forwarded as `goalPose` into `run#RobotArmTrajectoryPlanner`
- or all three at once

### Production note

The intended production setup is GPU-backed OpenVLA / OWLv2 inference deployed
through `moqui-deploy/industrial/openvla`. A CPU-only fallback was validated for
the `/ground` path using a lighter OWLViT grounding model, but the main
`openvla/openvla-7b` action model remains a GPU-oriented deployment target.

## Unified test data

`data/DeviceTestData.xml` is the canonical Moqui-side test suite for the component.
It is intentionally small but complete enough to exercise the main industrial
flows together:

- one control-cell `DeviceGroup`;
- one generic PLC, one drive, and one gateway as physical devices;
- atomic `DeviceConfig` records for factory defaults and production profiles;
- `DeviceRuleSet` and `DeviceRule` rows for process/task application;
- device-scoped `Parameter` values and config-scoped `Parameter` values;
- observability records for `ParameterLog` and `DeviceLog`, plus optional Mantle `Measurement` telemetry;
- `DeviceDashboard` assignments (Grafana paths of the Java screens; the Devices app shows none).

This XML file has `type="test"`: ordinary `seed,seed-initial,install` loading
does not load it. The base regression suite and this fixture need only
moqui-math and moqui-device, including MR-Moqui's scratch test database.

Optional WorkEffort and Measurement telemetry is isolated in
[`test/mantle/MantleTestData.xml`](test/mantle/MantleTestData.xml), outside `data/`.
To run tests using those records, install `mr-mantle` and temporarily add
`<depends-on name="mr-mantle"/>` to the test runtime's component manifest, then
explicitly load that file after normal seeds and `DeviceTestData.xml`. Restore
the ordinary manifest after testing. Mantle is never needed for normal use.
See [test instructions](test/README.md).

The Rust tests of `moqui-device-gateway` use the same IDs and device roles as
`DeviceTestData.xml`; keep them aligned when the scenario changes.

`data/HVACDemoData.xml` is the process-automation example reverse-engineered
from the `mantle-hvac` CODESYS application in `moqui-plc`. It contains the flat
HVAC status flow, Application/CPU, subsystem and atomic-device tree, the Civil
Cooling/Heating/Dehumidifying recipes composed through `DeviceRuleSet`, and the
approved MQTT live-parameter whitelist. Recipe values exclude runtime `actual`
durations and process feedback; those remain device-bound parameters. Device
and parameter names are logical Moqui names without the CODESYS `dev.` prefix;
the gateway/PLC projection adds that namespace only when emitting IEC paths.

### HVAC seed-first example

The HVAC file is also a worked example of how to create the declaration layer
for a real PLC Application. Its records are derived in the following order:

1. model the CODESYS Application/CPU as one `Device`/`PhysicalDevice`;
2. decompose the application into developer-approved subsystem `DeviceGroup`
   records and atomic devices such as pumps, valves, fans and dampers;
3. create reusable `ParameterDef` records, then bind logical values and runtime
   feedback to their owning devices with `Parameter`;
4. represent the UI-visible FSM with `StatusFlow`, `StatusFlowItem` and
   `StatusFlowTransition`, while keeping predicates, interlocks, state output
   functions and deterministic invocation order in PLC code;
5. declare atomic `DeviceConfig` recipes and compose them for each process mode
   through ordered `DeviceRuleSet`/`DeviceRule` rows;
6. whitelist only the reviewed, device-bound parameters that may receive live
   updates through `DeviceRequestItem`.

After `moqui-math` and `moqui-device` are installed under
`runtime/components/addon`, load the example with the normal Moqui seed-data flow:

```shell
# MR-Moqui master, after installing moqui-math and moqui-device:
./moq load seed-initial seed
```

The same reviewed seed then drives three downstream projections:

| Seed model | PLC/code-generation use | Gateway use |
| --- | --- | --- |
| `Device`, `PhysicalDevice`, groups and parameters | Generate and cross-check the `DeviceFacade`, atomic FB catalog and diagnostics scaffolding | Resolve controller, device and parameter identity without embedding IEC names in Moqui |
| `StatusFlow` topology | Generate status declarations and transition topology; complete code-owned predicates and state actions through the reviewed agent workflow | Expose the machine state model to Moqui screens and other consumers |
| `DeviceConfig`, `DeviceRuleSet`, `DeviceRule` | Define the complete configurable recipe surface, excluding actual/feedback values | `export#DeviceConfig` emits deterministic CODESYS txtrecipe assignments such as `dev.tempSetpoint` and `dev.coldGlycolPump.enableTime` |
| device-bound feedback parameters plus transport requests | Generate typed PLC/gateway mappings after protocol and physical binding are reviewed | Subscribe or poll acquisition values over MQTT v5 or OPC UA and update the corresponding Moqui parameters |
| approved live-update `DeviceRequestItem` rows | Generate the Application-specific `JsonToParametersMapper` used by `MqttParameterSub` | Publish only the whitelisted setpoints and timing parameters to the configured MQTT topic |

`HVACDemoData.xml` currently provides the authoritative device/feedback catalog,
the recipe-export request and the approved live-update request. Acquisition
`DeviceRequest` rows are application- and transport-specific: the agent creates
them from the reviewed signal catalog, sampling domains, MQTT topics or OPC UA
node IDs instead of inventing physical bindings in this generic example.

This separation is intentional. The seed remains authoritative for persistent
identity, configuration, request metadata and StatusFlow topology; generated
PLC code remains authoritative for process semantics, interlocks and the exact
execution order. The gateway executes the reviewed transport projection without
becoming a second configuration source.

## Related components

- **[moqui-math](https://github.com/moqui/moqui-math)** — the dual math model (models, runs, lineage, trajectories).
- **[moqui-plc](https://github.com/moqui/moqui-plc)** — generates IEC 61131-3 PLC code from this device model and its status flows.
- **[moqui-device-gateway](https://github.com/moqui/moqui-device-gateway)** — the field communication drivers: a Rust library on MR-Moqui (`mr-moqui`), or a standalone Java/Apache Camel service (`main`, formerly `master`).

## Dependencies

- **moqui-math** `1.0.0`

Driver components depend on this one: moqui-device-gateway (MR-Moqui) or moqui-plc4j (Java).

## Install

Follow the MR-Moqui setup below. The Java component, with its Gradle build, is on
the `main` branch.

## MR-Moqui branch

The services are described above (see [Services](#services)); the differences
from the Groovy version, in the model and in the services, are in
[SERVICE-PORT.md](SERVICE-PORT.md).

Use this branch with [MR-Moqui master](https://github.com/moqui/mr-moqui), plus
`moqui-math` under `runtime/components/addon`. Install
[moqui-device-gateway](https://github.com/moqui/moqui-device-gateway/blob/mr-moqui/README.md)
(branch `mr-moqui`) too to run requests on MQTT, OPC UA, Modbus TCP, EtherNet/IP or
EtherCAT devices; it
depends on this component. No Mantle component is required.
From the framework root:

```bash
./moq build --debug
./moq load --debug seed-initial
./moq load --debug seed
```

MR-Moqui runs the component's JavaScript/XML services and its Rust crate; there is
no Gradle build or JVM library on this branch. Field communication (MQTT, OPC UA,
Modbus TCP, EtherNet/IP, EtherCAT) runs on the drivers of
moqui-device-gateway in the same process, with no HTTP hop and no gateway API key;
files and SFTP use the framework's resource facade and `SftpClient`. OpenVLA is called
over HTTP with `call#OpenVla` and `call#OpenVlaGrounding`; a non-success HTTP
response stops the operation. For the canonical component test suite, follow
[test/README.md](test/README.md), which describes the optional Mantle telemetry setup.

### Trajectory planning on MR-Moqui

`run#RobotArmTrajectoryPlanner` runs the ONNX model **inside the framework
process** with ONNX Runtime, through the Rust tool `TrajectoryGenerator`
(`src/trajectory.rs`, the port of the Groovy class
`org.moqui.device.TrajectoryGenerator`, which used DJL). No HTTP provider is
involved.

ONNX is optional at build time; ordinary device and configuration use does not
need an inference runtime. Without the feature the planner fails with an error
that names it. To enable it, from MR-Moqui:

```bash
./moq build --debug -- --features moqui-device/onnx
export ORT_DYLIB_PATH=/absolute/path/to/libonnxruntime.so
```

The model is `MathModel` -> `MathModelDefContent` (`MmCntOnnx`) ->
`contentLocation`, read through the Moqui resource facade. A local or
`component://` file is loaded once and kept by the tool's factory while its
size and time, and those of an adjacent `<model>.onnx.data` file, stay the same;
up to `moqui-device@onnx-session-cache-max` models (default 8, the least recently used
leaves first). A model at another kind of location is copied to a temporary
directory with its `.data` file and loaded for the call, as the Groovy version
did with every model. Calls on one model run one at a time; different models run
independently. From a server-side script:

```javascript
const generator = ec.getTool("TrajectoryGenerator");
generator.normalizePoseVector([0, 0, 0, 0, 0, 0], "startPose"); // the checks of the Groovy class
generator.sessionCount(); generator.loadCount();                 // the models kept, the loads so far
generator.clear();                                               // load again on the next inference
```

This does not establish a real-time cycle budget. A missing feature, file or
library, or an output that is not whole six-value waypoints, is an error; there
is no fallback to interpolation or to another process.

The crate `examples/onnx-obstacle` is a separate experiment (an obstacle
corridor model with its own Rust runner); the services of the component do not
use it.

### Java/Rust compatibility scope

The domain model and service names are shared with the Java/Groovy component.
MR-Moqui implements the services with XML Actions, JavaScript and the Rust
`TrajectoryGenerator` tool. Java/DJL and Rust/ONNX Runtime both load the
registered ONNX model in-process with the 12-input TCP contract; the bundled
`data/ml/trajectory_planner.onnx` runs in the component tests.

Protocol execution belongs to a driver component. On MR-Moqui it is
moqui-device-gateway, a Rust driver library in the same process whose
`run#DeviceGatewayRequest` implements `run#DeviceRequestInternal`; on the Java
line it was moqui-plc4j, or the separate Quarkus/Camel gateway reached over HTTP.
Supported protocol options are documented in the gateway's `mr-moqui` README, and
which service took over each Camel route in [SERVICE-PORT.md](SERVICE-PORT.md).
