function execute(action, p) {
    if (action === "acquireReservation") return acquireReservation(p)
    if (action === "releaseReservation") return releaseReservation(p)
    if (action === "runPreparedMathModel") return runPreparedMathModel(p)
    throw new Error("Unknown Compute action: " + action)
}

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

function acquireReservation(p) {
    if (!ec.user.hasPermission("DEVICE_OPERATE")) {
        throw new Error("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission")
    }
    const now = ec.user.nowTimestamp
    const nowMsVal = tsMillis(now)
    const ttl = Number(p.ttlSeconds || 300) * 1000
    const expires = new Date(nowMsVal + ttl)
    const cur = ec.entity.find("moqui.device.DeviceReservation")
        .condition("deviceId", p.deviceId).useCache(false).one()
    if (cur && cur.statusId === "DrsReserved" && cur.ownerToken !== p.ownerToken) {
        const expMs = tsMillis(cur.expiresDate)
        if (expMs > nowMsVal) {
            throw new Error("DEVICE_BUSY: Device " + p.deviceId + " is reserved by " + cur.ownerToken)
        }
    }
    if (cur && cur.statusId === "DrsRestoreFailed") {
        throw new Error("DEVICE_RESTORE_FAILED: Device " + p.deviceId + " requires reconciliation before reuse")
    }
    const nextVer = cur && cur.version != null ? Number(cur.version) + 1 : 1
    const fields = {
        deviceId: p.deviceId,
        ownerToken: p.ownerToken,
        version: nextVer,
        statusId: "DrsReserved",
        acquiredDate: now,
        expiresDate: expires,
        previousPowerLimit: p.previousPowerLimit != null ? p.previousPowerLimit : null,
        lastError: null
    }
    if (cur) {
        ec.service.sync().name("update#moqui.device.DeviceReservation").parameters(fields).disableAuthz().call()
    } else {
        ec.service.sync().name("create#moqui.device.DeviceReservation").parameters(fields).disableAuthz().call()
    }
    return {reservationVersion: nextVer, acquiredDate: now, expiresDate: expires}
}

function releaseReservation(p) {
    const cur = ec.entity.find("moqui.device.DeviceReservation")
        .condition("deviceId", p.deviceId).useCache(false).one()
    if (!cur || cur.ownerToken !== p.ownerToken) {
        return {released: false}
    }
    const statusId = p.restoreFailed ? "DrsRestoreFailed" : "DrsReleased"
    ec.service.sync().name("update#moqui.device.DeviceReservation").parameters({
        deviceId: p.deviceId,
        statusId: statusId,
        lastError: p.lastError || null
    }).disableAuthz().call()
    return {released: true}
}

function runPreparedMathModel(p) {
    if (!ec.user.hasPermission("DEVICE_OPERATE")) {
        throw new Error("DEVICE_AUTHZ: Missing DEVICE_OPERATE permission")
    }
    if (!ec.user.hasPermission("MATH_MODEL_RUN")) {
        throw new Error("MATH_AUTHZ: Missing MATH_MODEL_RUN permission")
    }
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
    if (ruleSet.deviceId) {
        const groupRow = ec.entity.find("moqui.device.DeviceGroup")
            .condition("deviceId", ruleSet.deviceId).useCache(false).one()
        if (groupRow) {
            const members = expandGroupMembers(ruleSet.deviceId, tMs)
            if (!members[p.deviceId]) {
                throw new Error("DEVICE_OUT_OF_SCOPE: Device " + p.deviceId + " is not an active member of " + ruleSet.deviceId)
            }
        } else if (ruleSet.deviceId !== p.deviceId) {
            throw new Error("DEVICE_OUT_OF_SCOPE: RuleSet targets " + ruleSet.deviceId + ", not " + p.deviceId)
        }
    }
    const ruleCond = ec.entity.find("moqui.device.DeviceRule")
        .condition("deviceRuleSetId", p.deviceRuleSetId).useCache(false)
    if (p.deviceRuleId) ruleCond.condition("deviceRuleId", p.deviceRuleId)
    const rules = ruleCond.orderBy("priority,deviceRuleId").list()
    if (rules.length === 0) {
        throw new Error("RULE_NOT_FOUND: No matching DeviceRule for " + p.deviceRuleSetId)
    }
    const rootRule = rules[0]
    if (!isActiveRange(rootRule, tMs) || rootRule.isEnabled === "N") {
        throw new Error("RULE_EXPIRED: DeviceRule " + rootRule.deviceRuleId + " is expired or disabled")
    }
    if (rootRule.deviceId && rootRule.deviceId !== p.deviceId) {
        throw new Error("RULE_DEVICE_MISMATCH: Rule targets " + rootRule.deviceId + ", not " + p.deviceId)
    }

    // Dry-run config validation before reservation or hardware I/O
    if (rootRule.deviceConfigId) {
        const dry = ec.service.sync().name("moqui.device.DeviceServices.apply#DeviceConfig").parameters({
            deviceConfigId: rootRule.deviceConfigId,
            deviceId: p.deviceId,
            validateDeviceType: true,
            copyDeviceFields: false,
            dryRun: true
        }).call()
        const skippedLen = dry.skippedParameterKeySet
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

    // Pre-read observed initial power limit (if AccPreRead exists)
    let initialPowerLimit = 220.0
    const preReadReq = ec.entity.find("moqui.device.DeviceRequest").condition("requestName", "AccPreRead").useCache(false).one()
    if (preReadReq && preReadReq.isEnabled !== "N") {
        const preOut = ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
            .parameters({requestName: "AccPreRead"}).call()
        if (preOut && preOut.samples) {
            for (const s of preOut.samples) {
                if (s.parameterId && String(s.parameterId).indexOf("PWR") >= 0) {
                    initialPowerLimit = Number(s.value)
                }
            }
        }
    }

    // Acquire persistent reservation
    const res = ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation").parameters({
        deviceId: p.deviceId,
        ownerToken: ownerToken,
        ttlSeconds: p.ttlSeconds || 300,
        previousPowerLimit: initialPowerLimit
    }).call()

    let targetPowerLimit = initialPowerLimit
    let mathOutcome = null
    let mathModelRunId = null
    let restoreOutcome = {status: "SKIPPED", powerLimit: initialPowerLimit}

    try {
        // Apply target DeviceConfig in Moqui DB
        if (rootRule.deviceConfigId) {
            ec.service.sync().name("moqui.device.DeviceServices.apply#DeviceConfig").parameters({
                deviceConfigId: rootRule.deviceConfigId,
                deviceId: p.deviceId,
                validateDeviceType: true,
                copyDeviceFields: false,
                dryRun: false
            }).call()
            const reqParam = ec.entity.find("moqui.math.Parameter")
                .condition("deviceId", p.deviceId)
                .condition("parameterDefId", "GpuPowerLimit")
                .condition("parameterAlias", "requested")
                .useCache(false).one()
            if (reqParam && reqParam.numericValue != null) {
                targetPowerLimit = toNum(reqParam.numericValue)
            }
        }

        // Write & verify if not read-only and runDevice != 'N'
        const isReadOnly = rootRule.ruleTypeEnumId === "DrtCheckCompliance"
        if (!isReadOnly && p.runDevice !== "N") {
            ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                .parameters({requestName: "AccSetLimit"}).call()
            const verOut = ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                .parameters({requestName: "AccVerify"}).call()
            const tol = rootRule.floatingPointTolerance != null ? toNum(rootRule.floatingPointTolerance) : 1.0
            let observed = null
            if (verOut && verOut.samples) {
                for (const s of verOut.samples) {
                    if (s.parameterId && String(s.parameterId).indexOf("PWR") >= 0) observed = toNum(s.value)
                }
            }
            if (observed == null || Math.abs(observed - targetPowerLimit) > tol) {
                throw new Error("ADMISSION_FAILED: Observed power limit " + observed + " != target " + targetPowerLimit + " (tol " + tol + ")")
            }
        }

        const backendParam = ec.entity.find("moqui.math.Parameter")
            .condition("deviceId", p.deviceId)
            .condition("parameterDefId", "GpuBackendProfile")
            .useCache(false).one()
        const resourceDescriptor = {
            backend: backendParam ? (backendParam.symbolicValue || "cpu") : "cpu",
            deviceId: p.deviceId,
            ordinal: 0,
            dtype: "float64",
            reservationToken: ownerToken,
            reservationVersion: res.reservationVersion
        }

        // Run scientific model without open transaction
        if (p.mathModelId || p.mathModelDefId) {
            const mathIn = {persist: p.persist === true}
            if (p.mathModelId) mathIn.mathModelId = p.mathModelId
            if (p.mathModelDefId) mathIn.mathModelDefId = p.mathModelDefId
            if (p.inputs) mathIn.inputs = p.inputs
            mathOutcome = ec.service.sync().name("moqui.math.MathServices.run#MathModel").parameters(mathIn).call()
            if (mathOutcome && mathOutcome.mathModelRunId) mathModelRunId = mathOutcome.mathModelRunId
        } else {
            mathOutcome = {status: "NO_MODEL_SKIPPED"}
        }

        // Restore previous setpoint in reverse order if mutated
        let restoreFailed = false
        let restoreErr = null
        if (!isReadOnly && p.runDevice !== "N") {
            try {
                ec.service.sync().name("update#moqui.math.Parameter").parameters({
                    parameterId: "GPU_A_PWR_REQ",
                    numericValue: initialPowerLimit
                }).disableAuthz().call()
                ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                    .parameters({requestName: "AccRestore"}).call()
                const verRestore = ec.service.sync().name("moqui.device.DeviceServices.run#DeviceRequest")
                    .parameters({requestName: "AccVerify"}).call()
                restoreOutcome = {status: "RESTORED", powerLimit: initialPowerLimit, verify: verRestore}
            } catch (re) {
                restoreFailed = true
                restoreErr = String(re)
                restoreOutcome = {status: "RESTORE_FAILED", error: restoreErr}
            }
        }
        ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation").parameters({
            deviceId: p.deviceId,
            ownerToken: ownerToken,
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
        ec.message.pushErrors()
        try {
            ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation").parameters({
                deviceId: p.deviceId,
                ownerToken: ownerToken,
                restoreFailed: false,
                lastError: String(e)
            }).call()
        } finally {
            ec.message.popErrors()
        }
        throw e
    }
}

;({
    execute(action, p) {
        if (action === "acquireReservation") return acquireReservation(p)
        if (action === "releaseReservation") return releaseReservation(p)
        if (action === "runPreparedMathModel") return runPreparedMathModel(p)
        throw new Error("Unknown Compute action: " + action)
    }
})
