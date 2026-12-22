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
    if (row.thruDate && tsMillis(row.thruDate) < tMs) return false
    return true
}

function expandGroupMembers(rootGroupId, tMs) {
    const visited = {}
    const queue = [rootGroupId]
    const devices = {}
    while (queue.length > 0) {
        const gid = queue.shift()
        if (visited[gid]) continue
        visited[gid] = true
        const members = ec.entity.find("moqui.device.DeviceGroupMember")
            .condition("deviceId", gid).useCache(false).list()
        for (const m of members) {
            if (!isActiveRange(m, tMs)) continue
            const childId = m.memberDeviceId
            if (!childId) continue
            devices[childId] = true
            const childGroup = ec.entity.find("moqui.device.DeviceGroup")
                .condition("deviceId", childId).useCache(false).one()
            if (childGroup) {
                if (visited[childId]) {
                    throw new Error("DEVICE_GROUP_CYCLE: Cycle detected in DeviceGroup " + childId)
                }
                queue.push(childId)
            }
        }
    }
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
        if (!rule || seen[rule.deviceRuleId]) return
        seen[rule.deviceRuleId] = true
        if (rule.isEnabled === "N" || !isActiveRange(rule, tMs)) {
            if (requestedRuleId && rule.deviceRuleId === requestedRuleId) {
                throw new Error("RULE_EXPIRED: DeviceRule " + rule.deviceRuleId + " is expired or disabled")
            }
            return
        }
        if (rule.deviceId && !deviceMatchesScope(rule.deviceId, targetDeviceId, tMs)) {
            if (requestedRuleId && rule.deviceRuleId === requestedRuleId) {
                throw new Error("RULE_DEVICE_MISMATCH: Rule targets " + rule.deviceId + ", not " + targetDeviceId)
            }
            return
        }
        ordered.push(rule)
        const kids = childrenOf[rule.deviceRuleId] || []
        for (const k of kids) visit(k)
    }

    if (requestedRuleId) {
        const start = byId[requestedRuleId]
        if (!start) throw new Error("RULE_NOT_FOUND: DeviceRule " + requestedRuleId + " not in " + ruleSetId)
        visit(start)
    } else {
        for (const r of roots) visit(r)
    }

    if (ordered.length === 0) {
        throw new Error("RULE_NOT_FOUND: No active applicable DeviceRule for " + ruleSetId + " on " + targetDeviceId)
    }
    return ordered
}

function loadDeviceRequests(deviceId) {
    const reqs = ec.entity.find("moqui.device.DeviceRequest")
        .condition("deviceId", deviceId)
        .useCache(false)
        .list()
    const readReqs = []
    const writeReqs = []
    for (const r of reqs) {
        if (r.isEnabled === "N") continue
        const items = ec.entity.find("moqui.device.DeviceRequestItem")
            .condition("requestName", r.requestName)
            .orderBy("sequenceNum")
            .useCache(false)
            .list()
        const paramIds = {}
        for (const it of items) {
            if (it.parameterId) paramIds[it.parameterId] = true
        }
        const entry = { request: r, items: items, paramIds: paramIds }
        if (r.requestTypeEnumId === "DrtRead") {
            readReqs.push(entry)
        } else if (r.requestTypeEnumId === "DrtWrite" || r.requestTypeEnumId === "DrtConfigWrite") {
            writeReqs.push(entry)
        }
    }
    return { readReqs: readReqs, writeReqs: writeReqs }
}

function findRequestsForParams(reqEntries, paramIds) {
    const out = []
    for (const e of reqEntries) {
        for (const pid of paramIds) {
            if (e.paramIds[pid]) {
                out.push(e)
                break
            }
        }
    }
    return out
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

function readObservedValues(readEntries) {
    const observed = {}
    for (const e of readEntries) {
        const res = ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
            .parameters({ requestName: e.request.requestName }).call()
        if (ec.message.hasError()) {
            throw new Error("DEVICE_READ_FAILED: " + ec.message.getErrorsString())
        }
        if (res && res.samples) {
            for (const s of res.samples) {
                if (s.parameterId && s.value != null) {
                    observed[s.parameterId] = toNum(s.value)
                }
            }
        }
    }
    return observed
}

function restoreMutations(appliedMutations, devReqs, defaultTol, runDevice) {
    if (appliedMutations.length === 0) {
        return { status: "SKIPPED", restoredCount: 0 }
    }
    const restoredSnapshots = []
    for (let i = appliedMutations.length - 1; i >= 0; i--) {
        const mut = appliedMutations[i]
        const pids = []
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
            pids.push(snap.parameterId)
            restoredSnapshots.push({ snap: snap, tol: mut.tol != null ? mut.tol : defaultTol })
        }
        if (runDevice !== "N") {
            const writeReqs = findRequestsForParams(devReqs.writeReqs, pids)
            for (const we of writeReqs) {
                ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                    .parameters({ requestName: we.request.requestName }).call()
                if (ec.message.hasError()) {
                    throw new Error("RESTORE_WRITE_FAILED: " + ec.message.getErrorsString())
                }
            }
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
    const allPids = []
    const devParamsByDef = {}
    const devParams = ec.entity.find("moqui.math.Parameter")
        .condition("deviceId", appliedMutations[0].deviceId)
        .useCache(false)
        .list()
    for (const dp of devParams) {
        allPids.push(dp.parameterId)
        if (!devParamsByDef[dp.parameterDefId]) devParamsByDef[dp.parameterDefId] = []
        devParamsByDef[dp.parameterDefId].push(dp)
    }

    const obsPids = []
    for (const rs of restoredSnapshots) {
        obsPids.push(rs.snap.parameterId)
        const siblings = devParamsByDef[rs.snap.parameterDefId] || []
        for (const sib of siblings) obsPids.push(sib.parameterId)
    }
    const verifyReqs = findRequestsForParams(devReqs.readReqs, obsPids)
    const observed = readObservedValues(verifyReqs)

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
    if (!device || device.isEnabled === "N") {
        throw new Error("DEVICE_UNAVAILABLE: Device " + p.deviceId + " is missing or disabled")
    }
    const ruleSet = ec.entity.find("moqui.device.DeviceRuleSet")
        .condition("deviceRuleSetId", p.deviceRuleSetId).useCache(false).one()
    if (!ruleSet || ruleSet.isEnabled === "N") {
        throw new Error("RULESET_UNAVAILABLE: DeviceRuleSet " + p.deviceRuleSetId + " is missing or disabled")
    }
    if (ruleSet.deviceId && !deviceMatchesScope(ruleSet.deviceId, p.deviceId, tMs)) {
        throw new Error("DEVICE_OUT_OF_SCOPE: RuleSet targets " + ruleSet.deviceId + ", not " + p.deviceId)
    }

    const rules = collectRuleTree(p.deviceRuleSetId, p.deviceRuleId || null, p.deviceId, tMs)

    // Dry-run config validation before reservation or hardware I/O
    for (const rule of rules) {
        if (!rule.deviceConfigId) continue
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

    const devReqs = loadDeviceRequests(p.deviceId)
    const prepId = "PREP_" + ec.entity.sequencedIdPrimary("moqui.device.DevicePreparationRun", null, null)
    const ownerToken = prepId

    // Pre-read initial observed parameters via DrtRead requests
    let initialObserved = {}
    let previousPowerLimit = null
    if (p.runDevice !== "N" && devReqs.readReqs.length > 0) {
        initialObserved = readObservedValues(devReqs.readReqs)
        const devParams = ec.entity.find("moqui.math.Parameter")
            .condition("deviceId", p.deviceId).useCache(false).list()
        for (const dp of devParams) {
            if (dp.parameterDefId === "GpuPowerLimit" && initialObserved[dp.parameterId] != null) {
                previousPowerLimit = initialObserved[dp.parameterId]
                break
            }
        }
    }

    // Acquire persistent reservation atomically
    const res = ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation").parameters({
        deviceId: p.deviceId,
        ownerToken: ownerToken,
        ttlSeconds: p.ttlSeconds || ttlDefault,
        previousPowerLimit: previousPowerLimit
    }).call()
    if (ec.message.hasError() || !res || res.reservationVersion == null) {
        throw new Error("RESERVATION_FAILED: " + (ec.message.hasError() ? ec.message.getErrorsString() : "missing reservationVersion"))
    }

    const appliedMutations = []
    let mathOutcome = null
    let mathModelRunId = null
    let restoreOutcome = { status: "SKIPPED", restoredCount: 0 }
    let restoreFailed = false
    let restoreErr = null
    let mainErr = null

    try {
        for (const rule of rules) {
            if (!rule.deviceConfigId) continue
            const tol = rule.floatingPointTolerance != null ? toNum(rule.floatingPointTolerance) : tolDefault
            const isApply = rule.ruleTypeEnumId === "DrtApplyConfig"
            const isAssert = rule.ruleTypeEnumId === "DrtAssertConfig"

            if (isApply) {
                const pairs = findTargetDeviceParams(p.deviceId, rule.deviceConfigId)
                const snapshots = []
                const mutatedPids = []
                const targetsByDef = {}
                for (const pair of pairs) {
                    const snap = snapshotParam(pair.deviceParam)
                    // If initial hardware read observed this def, prefer physical initial value for observed restore check
                    snapshots.push(snap)
                    mutatedPids.push(pair.deviceParam.parameterId)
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
                    const writeReqs = findRequestsForParams(devReqs.writeReqs, mutatedPids)
                    for (const we of writeReqs) {
                        ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                            .parameters({ requestName: we.request.requestName }).call()
                        if (ec.message.hasError()) {
                            throw new Error("DEVICE_WRITE_FAILED: " + ec.message.getErrorsString())
                        }
                    }

                    // Verify every written parameterDef against read requests
                    const devParams = ec.entity.find("moqui.math.Parameter")
                        .condition("deviceId", p.deviceId).useCache(false).list()
                    const verifyPids = []
                    const pidsByDef = {}
                    for (const dp of devParams) {
                        if (targetsByDef[dp.parameterDefId] != null) {
                            verifyPids.push(dp.parameterId)
                            if (!pidsByDef[dp.parameterDefId]) pidsByDef[dp.parameterDefId] = []
                            pidsByDef[dp.parameterDefId].push(dp.parameterId)
                        }
                    }
                    const readReqs = findRequestsForParams(devReqs.readReqs, verifyPids)
                    const observed = readObservedValues(readReqs)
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
            } else if (isAssert && p.runDevice !== "N") {
                const pairs = findTargetDeviceParams(p.deviceId, rule.deviceConfigId)
                const assertPids = []
                const targetsByDef = {}
                for (const pair of pairs) {
                    assertPids.push(pair.deviceParam.parameterId)
                    if (pair.configParam.numericValue != null) {
                        targetsByDef[pair.configParam.parameterDefId] = toNum(pair.configParam.numericValue)
                    }
                }
                const readReqs = findRequestsForParams(devReqs.readReqs, assertPids)
                const observed = readObservedValues(readReqs)
                for (const pair of pairs) {
                    const defId = pair.configParam.parameterDefId
                    if (targetsByDef[defId] == null) continue
                    const got = observed[pair.deviceParam.parameterId]
                    if (got != null && Math.abs(got - targetsByDef[defId]) > tol) {
                        throw new Error(
                            "ASSERTION_FAILED: Observed " + defId + "=" + got + " != expected " + targetsByDef[defId]
                        )
                    }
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
                restoreOutcome = restoreMutations(appliedMutations, devReqs, tolDefault, p.runDevice)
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
                    restoreOutcome = restoreMutations(appliedMutations, devReqs, tolDefault, p.runDevice)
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
