/*
 * Compute device preparation & reservation coordinator (F7/F8, P0.1–P0.4).
 * Zero demo-specific device/request/parameter IDs or hardcoded defaults:
 * general defaults come from MoquiConf.xml; device configs and requests come from entities.
 */

function toNum(v) {
    if (v == null) return 0
    if (typeof v === "number") return v
    if (typeof v.toNumber === "function") return v.toNumber()
    return Number(v)
}

function tsMillis(ts) {
    if (ts == null) return 0
    if (typeof ts === "number") return ts
    if (ts.time != null) return Number(ts.time)
    if (typeof ts.getTime === "function") return Number(ts.getTime())
    return Number(ec.user.timestampMillis(ts))
}

function nowMs() {
    return tsMillis(ec.user.nowTimestamp)
}

function confVal(key, requiredDesc) {
    const v = ec.factory && typeof ec.factory.getConfValue === "function"
        ? ec.factory.getConfValue("moqui-device@" + key)
        : null
    if (v == null || String(v).trim() === "") {
        throw new Error("CONF_MISSING: Missing moqui-device@" + key + " in MoquiConf.xml (" + requiredDesc + ")")
    }
    return String(v).trim()
}

function isActiveRange(row, tMs) {
    if (row.fromDate && tsMillis(row.fromDate) > tMs) return false
    if (row.thruDate && tsMillis(row.thruDate) <= tMs) return false
    return true
}

function expandGroupMembers(rootGroupId, tMs) {
    const complete = new Set()
    const active = new Set()
    const devices = Object.create(null)
    function visit(gid) {
        if (active.has(gid)) throw new Error("DEVICE_GROUP_CYCLE: " + gid)
        if (complete.has(gid)) return
        active.add(gid)
        const members = ec.entity.find("moqui.device.DeviceGroupMember")
            .condition("deviceId", gid).useCache(false).list()
        for (const member of members) {
            if (member.statusId && member.statusId !== "DgmsAlive") continue
            const id = member.memberDeviceId
            const child = ec.entity.find("moqui.device.Device").condition("deviceId", id).useCache(false).one()
            if (!child || !isActiveRange(child, tMs)) continue
            devices[id] = true
            if (ec.entity.find("moqui.device.DeviceGroup").condition("deviceId", id).useCache(false).one()) visit(id)
        }
        active.delete(gid)
        complete.add(gid)
    }
    visit(rootGroupId)
    return devices
}

function deviceMatchesScope(scopeDeviceId, targetDeviceId, tMs) {
    if (!scopeDeviceId || scopeDeviceId === targetDeviceId) return true
    const groupRow = ec.entity.find("moqui.device.DeviceGroup")
        .condition("deviceId", scopeDeviceId).useCache(false).one()
    if (!groupRow) return false
    const members = expandGroupMembers(scopeDeviceId, tMs)
    return !!members[targetDeviceId]
}

function collectRuleTree(ruleSetId, requestedRuleId, targetDeviceId, tMs) {
    const allRules = ec.entity.find("moqui.device.DeviceRule")
        .condition("deviceRuleSetId", ruleSetId)
        .orderBy("priority,deviceRuleId")
        .useCache(false)
        .list()
    if (allRules.length === 0) {
        throw new Error("RULE_NOT_FOUND: No DeviceRule for " + ruleSetId)
    }

    const byId = {}
    const childrenOf = {}
    const roots = []
    for (const r of allRules) {
        byId[r.deviceRuleId] = r
        const pid = r.parentRuleId || "__ROOT__"
        if (!childrenOf[pid]) childrenOf[pid] = []
        childrenOf[pid].push(r)
        if (!r.parentRuleId) roots.push(r)
    }

    const ordered = []
    const seen = {}
    function visit(rule) {
        if (seen[rule.deviceRuleId]) throw new Error("RULE_CYCLE: " + rule.deviceRuleId)
        seen[rule.deviceRuleId] = true
        if (rule.isEnabled === "N" || !isActiveRange(rule, tMs))
            throw new Error("RULE_EXPIRED: " + rule.deviceRuleId)
        if (rule.deviceId && !deviceMatchesScope(rule.deviceId, targetDeviceId, tMs))
            throw new Error("RULE_DEVICE_MISMATCH: " + rule.deviceRuleId)
        ordered.push(rule)
        const kids = childrenOf[rule.deviceRuleId] || []
        for (const k of kids) visit(k)
    }

    if (requestedRuleId) {
        const start = byId[requestedRuleId]
        if (!start) throw new Error("RULE_NOT_FOUND: DeviceRule " + requestedRuleId + " not in " + ruleSetId)
        visit(start)
    } else {
        if (roots.length !== 1) throw new Error("Select an explicit task for " + ruleSetId)
        visit(roots[0])
        if (ordered.length !== allRules.length) throw new Error("Disconnected rule tree: " + ruleSetId)
    }

    if (ordered.length === 0) {
        throw new Error("RULE_NOT_FOUND: No active applicable DeviceRule for " + ruleSetId + " on " + targetDeviceId)
    }
    return ordered
}

function findTargetDeviceParams(deviceId, deviceConfigId) {
    const cfgParams = ec.entity.find("moqui.math.Parameter")
        .condition("deviceConfigId", deviceConfigId)
        .useCache(false)
        .list()
    const devParams = ec.entity.find("moqui.math.Parameter")
        .condition("deviceId", deviceId)
        .useCache(false)
        .list()
    const matched = []
    for (const cp of cfgParams) {
        for (const dp of devParams) {
            const aliasMatch = (cp.parameterAlias || null) === (dp.parameterAlias || null)
            if (dp.parameterDefId === cp.parameterDefId && aliasMatch) {
                matched.push({ deviceParam: dp, configParam: cp })
            }
        }
    }
    return matched
}

// The numeric bounds of a check: a parameter of the configuration with the alias min (value >= bound), max (value <= bound)
// or none (value equal to it within the tolerance), of the ParameterDef that the device observes.
function configBounds(deviceConfigId) {
    return ec.entity.find("moqui.math.Parameter").condition("deviceConfigId", deviceConfigId).useCache(false).list()
        .filter(cp => cp.numericValue != null)
}

// The one parameter of the device, of the alias observed, that a driver reads for parameterDefId.
function observedParameter(deviceId, parameterDefId) {
    const found = ec.entity.find("moqui.math.Parameter").condition("deviceId", deviceId)
        .condition("parameterDefId", parameterDefId).condition("parameterAlias", "observed").useCache(false).list()
    if (found.length !== 1) throw new Error("CONFIG_MISSING_PARAMS: " + deviceId + " needs one observed " + parameterDefId)
    return found[0]
}

function snapshotParam(dp) {
    return {
        parameterId: dp.parameterId,
        parameterDefId: dp.parameterDefId,
        parameterAlias: dp.parameterAlias || null,
        numericValue: dp.numericValue != null ? toNum(dp.numericValue) : null,
        symbolicValue: dp.symbolicValue != null ? String(dp.symbolicValue) : null,
        textValue: dp.textValue != null ? String(dp.textValue) : null,
        parameterEnumId: dp.parameterEnumId != null ? String(dp.parameterEnumId) : null
    }
}

// A deployment's post-commit rule supplies fresh samples for the active assignment.
function sampleDevice(lease, writeDesired, lastSeen) {
    const out = ec.service.sync().name("moqui.device.ComputeServices.synchronize#ReservedDevice")
        .parameters(Object.assign({writeDesired}, lease)).call()
    if (ec.message.hasError() || !out?.samples?.length)
        throw new Error("DEVICE_SYNC_FAILED: " + ec.message.getErrorsString())
    const values = {}
    for (const sample of out.samples) {
        const stamp = Number(sample.sourceTime)
        const id = sample.parameterId
        if (!id || sample.deviceId !== lease.deviceId || sample.quality !== "GOOD" ||
                sample.sourceTime == null || !Number.isFinite(stamp) || stamp <= (lastSeen[id] ?? -Infinity) ||
                sample.value == null || !Number.isFinite(toNum(sample.value)))
            throw new Error("Invalid or stale sample on " + lease.deviceId + ": " + id)
        lastSeen[id] = stamp
        values[id] = toNum(sample.value)
    }
    return values
}

function restoreMutations(appliedMutations, synchronize, defaultTol, runDevice) {
    if (appliedMutations.length === 0) {
        return { status: "SKIPPED", restoredCount: 0 }
    }
    const restoredSnapshots = []
    for (let i = appliedMutations.length - 1; i >= 0; i--) {
        const mut = appliedMutations[i]
        for (const snap of mut.snapshots) {
            ec.service.sync().name("update#moqui.math.Parameter").parameters({
                parameterId: snap.parameterId,
                numericValue: snap.numericValue,
                symbolicValue: snap.symbolicValue,
                textValue: snap.textValue,
                parameterEnumId: snap.parameterEnumId
            }).requireNewTransaction(true).disableAuthz().call()
            if (ec.message.hasError()) {
                throw new Error("RESTORE_TWIN_FAILED: " + ec.message.getErrorsString())
            }
            restoredSnapshots.push({ snap: snap, tol: mut.tol != null ? mut.tol : defaultTol })
        }
    }

    if (runDevice === "N") {
        return {
            status: "SKIPPED",
            restoredCount: restoredSnapshots.length,
            verifiedCount: 0
        }
    }

    // Verify every restored numeric parameter on the device
    const devParamsByDef = {}
    const devParams = ec.entity.find("moqui.math.Parameter")
        .condition("deviceId", appliedMutations[0].deviceId)
        .useCache(false)
        .list()
    for (const dp of devParams) {
        if (!devParamsByDef[dp.parameterDefId]) devParamsByDef[dp.parameterDefId] = []
        devParamsByDef[dp.parameterDefId].push(dp)
    }

    const observed = synchronize(true)

    let verifiedCount = 0
    for (const rs of restoredSnapshots) {
        if (rs.snap.numericValue == null) continue
        const expected = rs.snap.numericValue
        // Match either exact parameterId or sibling observed parameter of same parameterDefId
        let got = observed[rs.snap.parameterId]
        if (got == null) {
            const siblings = devParamsByDef[rs.snap.parameterDefId] || []
            for (const sib of siblings) {
                if (observed[sib.parameterId] != null) {
                    got = observed[sib.parameterId]
                    break
                }
            }
        }
        if (got == null || Math.abs(got - expected) > rs.tol) {
            throw new Error(
                "RESTORE_VERIFY_FAILED: Parameter " + rs.snap.parameterId +
                " observed=" + got + " expected=" + expected + " (tol=" + rs.tol + ")"
            )
        }
        verifiedCount++
    }

    return {
        status: "RESTORED",
        restoredCount: restoredSnapshots.length,
        verifiedCount: verifiedCount,
        observed: observed
    }
}

// The audit of a preparation, in its own transaction so that it stays after a failure.
function recordPreparation(row) {
    ec.service.sync().name("create#moqui.device.DevicePreparationRun").parameters(row)
        .requireNewTransaction(true).disableAuthz().call()
    if (ec.message.hasError()) {
        const error = ec.message.getErrorsString()
        ec.message.clearErrors()
        ec.logger.error("DevicePreparationRun " + row.preparationId + " not recorded: " + error)
    }
}

function runPreparedMathModel(p) {
    if (!ec.user.hasPermission("DEVICE_OPERATE")) {
        throw new Error("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission")
    }
    if (!ec.user.hasPermission("MATH_MODEL_RUN")) {
        throw new Error("MATH_AUTHZ: Missing MATH_MODEL_RUN permission")
    }

    const ttlDefault = Number(confVal("reservation-ttl-seconds", "default reservation TTL"))
    const tolDefault = Number(confVal("default-compute-tolerance", "default floatingPointTolerance"))
    const backendDefault = confVal("default-compute-backend", "default compute backend")
    const dtypeDefault = confVal("default-compute-dtype", "default compute dtype")
    const ordinalDefault = Number(confVal("default-compute-ordinal", "default compute ordinal"))

    const tMs = nowMs()
    const device = ec.entity.find("moqui.device.Device").condition("deviceId", p.deviceId).useCache(false).one()
    if (!device || !isActiveRange(device, tMs)) {
        throw new Error("DEVICE_UNAVAILABLE: Device " + p.deviceId + " is missing or disabled")
    }
    const ruleSet = ec.entity.find("moqui.device.DeviceRuleSet")
        .condition("deviceRuleSetId", p.deviceRuleSetId).useCache(false).one()
    if (!ruleSet || !isActiveRange(ruleSet, tMs)) {
        throw new Error("RULESET_UNAVAILABLE: DeviceRuleSet " + p.deviceRuleSetId + " is missing or disabled")
    }
    if (ruleSet.deviceId && !deviceMatchesScope(ruleSet.deviceId, p.deviceId, tMs)) {
        throw new Error("DEVICE_OUT_OF_SCOPE: RuleSet targets " + ruleSet.deviceId + ", not " + p.deviceId)
    }

    const rules = collectRuleTree(p.deviceRuleSetId, p.deviceRuleId || null, p.deviceId, tMs)

    // Dry-run config validation before reservation or hardware I/O
    for (const rule of rules) {
        if (!rule.deviceConfigId) continue
        const cfg = ec.entity.find("moqui.device.DeviceConfig").condition("deviceConfigId", rule.deviceConfigId).useCache(false).one()
        if (!cfg || !isActiveRange(cfg, tMs)) throw new Error("Invalid configuration " + rule.deviceConfigId)
        // a check writes nothing: each of its bounds needs one observed parameter of the device
        if (rule.ruleTypeEnumId !== "DrtApplyConfig") {
            for (const bound of configBounds(rule.deviceConfigId)) observedParameter(p.deviceId, bound.parameterDefId)
            continue
        }
        const dry = ec.service.sync().name("moqui.device.DeviceServices.apply#DeviceConfig").parameters({
            deviceConfigId: rule.deviceConfigId,
            deviceId: p.deviceId,
            validateDeviceType: true,
            copyDeviceFields: false,
            dryRun: true
        }).call()
        if (ec.message.hasError()) {
            throw new Error("CONFIG_DRY_RUN_FAILED: " + ec.message.getErrorsString())
        }
        const skippedLen = dry && dry.skippedParameterKeySet
            ? (typeof dry.skippedParameterKeySet.size === "function"
                ? dry.skippedParameterKeySet.size()
                : (dry.skippedParameterKeySet.length || 0))
            : 0
        if (skippedLen > 0) {
            throw new Error("CONFIG_MISSING_PARAMS: Missing target parameters on " + p.deviceId + ": " + dry.skippedParameterKeySet)
        }
    }

    const prepId = "PREP_" + ec.entity.sequencedIdPrimary("moqui.device.DevicePreparationRun", null, null)
    const ownerToken = prepId
    const audit = {
        preparationId: prepId, deviceId: p.deviceId, deviceRuleSetId: p.deviceRuleSetId, deviceRuleId: p.deviceRuleId || null,
        mathModelId: p.mathModelId || null, ownerToken, createdDate: ec.user.nowTimestamp
    }

    // Acquire persistent reservation atomically
    const res = ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation").parameters({
        deviceId: p.deviceId,
        ownerToken: ownerToken,
        ttlSeconds: p.ttlSeconds ?? ttlDefault
    }).call()
    if (ec.message.hasError() || !res || res.reservationVersion == null) {
        throw new Error("RESERVATION_FAILED: " + (ec.message.hasError() ? ec.message.getErrorsString() : "missing reservationVersion"))
    }

    const lastSeen = {}
    const lease = {deviceId: p.deviceId, ownerToken, reservationVersion: res.reservationVersion}
    const synchronize = writeDesired => sampleDevice(lease, writeDesired, lastSeen)
    const appliedMutations = []
    let mathOutcome = null
    let mathModelRunId = null
    let restoreOutcome = { status: "SKIPPED", restoredCount: 0 }
    let restoreFailed = false
    let restoreErr = null
    let mainErr = null

    try {
        let observed = p.runDevice === "N" ? {} : synchronize(false)
        for (const rule of rules) {
            if (!rule.deviceConfigId) continue
            const tol = rule.floatingPointTolerance != null ? toNum(rule.floatingPointTolerance) : tolDefault
            const isApply = rule.ruleTypeEnumId === "DrtApplyConfig"
            const isAssert = rule.ruleTypeEnumId === "DrtAssertConfig"

            if (isApply && p.runDevice === "N") {
                if (p.mathModelId || p.mathModelDefId) throw new Error("ADMISSION_FAILED: Device writes are disabled")
                continue
            }
            if (isApply) {
                const pairs = findTargetDeviceParams(p.deviceId, rule.deviceConfigId)
                const snapshots = []
                const targetsByDef = {}
                for (const pair of pairs) {
                    const snap = snapshotParam(pair.deviceParam)
                    if (snap.numericValue != null) {
                        const actual = ec.entity.find("moqui.math.Parameter").condition("deviceId", p.deviceId)
                            .condition("parameterDefId", snap.parameterDefId).condition("parameterAlias", "observed").useCache(false).one()
                        if (!actual || observed[actual.parameterId] == null || Math.abs(observed[actual.parameterId] - snap.numericValue) > tol)
                            throw new Error("Unconfirmed previous value for " + snap.parameterId)
                    }
                    snapshots.push(snap)
                    if (pair.configParam.numericValue != null) {
                        targetsByDef[pair.configParam.parameterDefId] = toNum(pair.configParam.numericValue)
                    }
                }
                appliedMutations.push({
                    deviceId: p.deviceId,
                    deviceRuleId: rule.deviceRuleId,
                    snapshots: snapshots,
                    tol: tol
                })

                ec.service.sync().name("moqui.device.DeviceServices.apply#DeviceConfig").parameters({
                    deviceConfigId: rule.deviceConfigId,
                    deviceId: p.deviceId,
                    validateDeviceType: true,
                    copyDeviceFields: false,
                    dryRun: false
                }).call()
                if (ec.message.hasError()) {
                    throw new Error("APPLY_CONFIG_FAILED: " + ec.message.getErrorsString())
                }

                if (p.runDevice !== "N") {
                    // Verify every written parameterDef against read requests
                    const devParams = ec.entity.find("moqui.math.Parameter")
                        .condition("deviceId", p.deviceId).useCache(false).list()
                    const pidsByDef = {}
                    for (const dp of devParams) {
                        if (targetsByDef[dp.parameterDefId] != null) {
                            if (!pidsByDef[dp.parameterDefId]) pidsByDef[dp.parameterDefId] = []
                            pidsByDef[dp.parameterDefId].push(dp.parameterId)
                        }
                    }
                    observed = synchronize(true)
                    for (const defId of Object.keys(targetsByDef)) {
                        const targetVal = targetsByDef[defId]
                        let got = null
                        for (const pid of (pidsByDef[defId] || [])) {
                            if (observed[pid] != null) {
                                got = observed[pid]
                                break
                            }
                        }
                        if (got == null || Math.abs(got - targetVal) > tol) {
                            throw new Error(
                                "ADMISSION_FAILED: Observed " + defId + "=" + got + " != target " + targetVal + " (tol " + tol + ")"
                            )
                        }
                    }
                }
            } else if ((isAssert || rule.ruleTypeEnumId === "DrtCheckCompliance") && p.runDevice !== "N") {
                for (const bound of configBounds(rule.deviceConfigId)) {
                    const required = toNum(bound.numericValue)
                    const value = observed[observedParameter(p.deviceId, bound.parameterDefId).parameterId]
                    if (value == null) throw new Error("Missing observation for " + bound.parameterDefId)
                    const alias = bound.parameterAlias || null
                    const valid = alias === "min" ? value >= required :
                        alias === "max" ? value <= required : Math.abs(value - required) <= tol
                    if (!valid)
                        throw new Error("ASSERTION_FAILED: " + bound.parameterDefId + (alias ? " " + alias : "") +
                            " " + required + ", observed " + value)
                }
            }
        }

        // Resolve resource descriptor from device parameters + MoquiConf defaults
        const devParams = ec.entity.find("moqui.math.Parameter")
            .condition("deviceId", p.deviceId).useCache(false).list()
        let backendVal = backendDefault
        let dtypeVal = dtypeDefault
        let ordinalVal = ordinalDefault
        for (const dp of devParams) {
            if (dp.parameterDefId === "GpuBackendProfile" && dp.symbolicValue) backendVal = String(dp.symbolicValue)
            if (dp.parameterDefId === "GpuDtype" && dp.symbolicValue) dtypeVal = String(dp.symbolicValue)
            if (dp.parameterDefId === "GpuDeviceOrdinal" && dp.numericValue != null) ordinalVal = toNum(dp.numericValue)
        }

        const resourceDescriptor = {
            backend: backendVal,
            deviceId: p.deviceId,
            ordinal: ordinalVal,
            dtype: dtypeVal,
            reservationToken: ownerToken,
            reservationVersion: res.reservationVersion
        }

        // Execute math model forwarding resourceDescriptor (P0.4)
        if (p.mathModelId || p.mathModelDefId) {
            const mathIn = {
                persist: p.persist === true,
                resourceDescriptor: resourceDescriptor
            }
            if (p.mathModelId) mathIn.mathModelId = p.mathModelId
            if (p.mathModelDefId) mathIn.mathModelDefId = p.mathModelDefId
            if (p.inputs) mathIn.inputs = p.inputs
            mathOutcome = ec.service.sync().name("moqui.math.MathServices.run#MathModel").parameters(mathIn).call()
            if (ec.message.hasError()) {
                throw new Error("MATH_RUN_FAILED: " + ec.message.getErrorsString())
            }
            if (mathOutcome && mathOutcome.mathModelRunId) mathModelRunId = mathOutcome.mathModelRunId
        } else {
            mathOutcome = { status: "NO_MODEL_SKIPPED" }
        }

        if (appliedMutations.length > 0) {
            try {
                restoreOutcome = restoreMutations(appliedMutations, synchronize, tolDefault, p.runDevice)
            } catch (re) {
                restoreFailed = true
                restoreErr = String(re)
                restoreOutcome = { status: "RESTORE_FAILED", error: restoreErr }
            }
        }

        ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation").parameters({
            deviceId: p.deviceId,
            ownerToken: ownerToken,
            reservationVersion: res.reservationVersion,
            restoreFailed: restoreFailed,
            lastError: restoreErr
        }).call()

        recordPreparation(Object.assign(audit, {
            reservationVersion: res.reservationVersion, mathModelRunId,
            mathStatus: mathOutcome && mathOutcome.status != null ? String(mathOutcome.status) : null,
            restoreStatus: restoreOutcome.status, completedDate: ec.user.nowTimestamp, errorMessage: restoreErr && restoreErr.slice(0, 255)
        }))
        return {
            preparationId: prepId,
            mathModelRunId: mathModelRunId,
            mathOutcome: mathOutcome,
            restoreOutcome: restoreOutcome,
            resourceDescriptor: resourceDescriptor
        }
    } catch (e) {
        mainErr = e
        ec.message.pushErrors()
        ec.message.clearErrors()
        try {
            if (appliedMutations.length > 0) {
                try {
                    restoreOutcome = restoreMutations(appliedMutations, synchronize, tolDefault, p.runDevice)
                } catch (re) {
                    restoreFailed = true
                    restoreErr = String(re)
                    restoreOutcome = { status: "RESTORE_FAILED", error: restoreErr }
                }
            }
            ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation").parameters({
                deviceId: p.deviceId,
                ownerToken: ownerToken,
                reservationVersion: res.reservationVersion,
                restoreFailed: restoreFailed,
                lastError: restoreErr || String(e)
            }).call()
            recordPreparation(Object.assign(audit, {
                reservationVersion: res.reservationVersion, mathModelRunId, mathStatus: "FAILED",
                restoreStatus: restoreOutcome.status, completedDate: ec.user.nowTimestamp,
                errorMessage: String(e).slice(0, 255)
            }))
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
        throw mainErr
    }
}

;({
    execute(action, p) {
        if (action === "runPreparedMathModel") return runPreparedMathModel(p)
        throw new Error("Unknown Compute action: " + action)
    }
})
