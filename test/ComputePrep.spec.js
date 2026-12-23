const lib = ec.resource.script("component://moqui-device/test/Devices/DevicesSpecLib.js")
const {users, ensureUsers, asUser} = lib
const deviceOf = id => lib.system(() => ec.entity.find("moqui.device.Device").condition("deviceId", id).useCache(false).one())
const call = (name, params) => {
    try {
        const out = ec.service.sync().name(name).parameters(params).call()
        const error = ec.message.hasError() ? ec.message.getErrorsString() : null
        return error ? {error} : {out}
    } catch (e) {
        return {error: String(e) + ec.message.getErrorsString()}
    } finally {
        ec.message.clearErrors()
    }
}

spec({
    setupSpec() {
        ensureUsers()
    }
})

feature("ComputeServices.run#PreparedMathModel prepares 220->180->220 and puts the device back at standstill", {
    when() {
        return asUser("john.doe", () => {
            const out = ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                deviceId: "GPU_A",
                deviceRuleSetId: "GpuTrainPrep",
                runDevice: "Y"
            }).call()
            const obs = lib.system(() =>
                ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_OBS").useCache(false).one())
            return {out, dev: deviceOf("GPU_A"), obs}
        })
    },
    then({out, dev, obs}) {
        out.resourceDescriptor.backend == "cpu"
        out.resourceDescriptor.reservationToken == null
        out.restoreOutcome.status == "RESTORED"
        out.restoreOutcome.verifiedCount >= 1
        (obs.numericValue.toNumber ? obs.numericValue.toNumber() : Number(obs.numericValue)) == 220
        dev.statusId == "DbsStandstill"
        dev.deviceRuleSetId == null
    }
})

feature("ComputeServices.run#PreparedMathModel supports read-only profile without physical writes", {
    when() {
        return asUser("john.doe", () => {
            const out = ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                deviceId: "GPU_A",
                deviceRuleSetId: "GpuTrainReadOnly"
            }).call()
            return {out}
        })
    },
    then({out}) {
        out.restoreOutcome.status == "SKIPPED"
        out.resourceDescriptor.deviceId == "GPU_A"
    }
})

feature("ComputeServices.run#PreparedMathModel refuses runDevice=N physical writes and puts the device back", {
    when() {
        return asUser("john.doe", () => {
            const out = ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                deviceId: "GPU_A",
                deviceRuleSetId: "GpuTrainPrep",
                runDevice: "N"
            }).call()
            return {out}
        })
    },
    then({out}) {
        out.restoreOutcome.status == "SKIPPED"
    }
})

feature("ComputeServices.run#PreparedMathModel refuses caller without DEVICE_OPERATE", {
    when() {
        return asUser(users.reader, () => {
            let err = null
            try {
                ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                    deviceId: "GPU_A",
                    deviceRuleSetId: "GpuTrainPrep"
                }).call()
            } catch (e) {
                err = String(e)
            }
            return {err}
        })
    },
    then({err}) {
        err != null && (err.includes("DEVICE_AUTHZ") || err.includes("not authorized"))
    }
})

feature("Only one of two concurrent transactions claims a device, the other finds it busy", {
    when() {
        const outcomes = parallel(2, () => {
            const helpers = ec.resource.script("component://moqui-device/test/Devices/DevicesSpecLib.js")
            return helpers.asUser("john.doe", () => {
                try {
                    const out = ec.service.sync().name("moqui.device.ComputeServices.claim#ComputeDevice")
                        .parameters({deviceId: "GPU_A", deviceRuleSetId: "GpuTrainPrep"}).call()
                    const error = ec.message.hasError() ? ec.message.getErrorsString() : null
                    return error ? {error} : {previousStatusId: out.previousStatusId, claimGeneration: out.claimGeneration}
                } catch (e) {
                    return {error: String(e) + ec.message.getErrorsString()}
                } finally {
                    ec.message.clearErrors()
                }
            })
        }, {}, {transaction: false})
        const winners = outcomes.filter(o => o.previousStatusId)
        const running = deviceOf("GPU_A")
        for (const winner of winners) {
            asUser("john.doe", () => call("moqui.device.ComputeServices.release#ComputeDevice",
                {deviceId: "GPU_A", previousStatusId: winner.previousStatusId, claimGeneration: winner.claimGeneration}))
        }
        return {winners, busy: outcomes.filter(o => String(o.error).includes("DEVICE_BUSY")), running, after: deviceOf("GPU_A")}
    },
    then({winners, busy, running, after}) {
        winners.length == 1
        winners[0].previousStatusId == "DbsStandstill"
        busy.length == 1
        running.statusId == "DbsRun"
        running.deviceRuleSetId == "GpuTrainPrep"
        after.statusId == "DbsStandstill"
    }
})

feature("ComputeServices.run#PreparedMathModel prepares GPU_B (250->180->250) and runs a real Candle mathModelId", {
    when() {
        return asUser("john.doe", () => {
            ec.service.sync().name("moqui.math.MathServices.load#Math").parameters({
                persist: true,
                replace: true,
                text: "definition PrepCandleLinear : DeepLearningModel, Inference\n" +
                    "  let x ∈ ℝ^{2×2}, W ∈ ℝ^{2×2}, b ∈ ℝ^{2}\n" +
                    "  y ≔ ReLU(x W + b)\n" +
                    "model prep_candle_linear ≔ PrepCandleLinear solved by Candle\n"
            }).call()
            const out = ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                deviceId: "GPU_B",
                deviceRuleSetId: "GpuTrainPrepB",
                mathModelId: "prep_candle_linear",
                inputs: {
                    x: [[1.0, -2.0], [3.0, 4.0]],
                    W: [[1.0, 0.0], [0.0, 1.0]],
                    b: [0.5, 0.5]
                },
                runDevice: "Y"
            }).call()
            const reqB = lib.system(() =>
                ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_B_PWR_REQ").useCache(false).one())
            return {out, dev: deviceOf("GPU_B"), reqB}
        })
    },
    then({out, dev, reqB}) {
        out.mathModelRunId != null
        out.mathOutcome.status == "Solved"
        out.mathOutcome.engine == "MmsmCandle"
        out.resourceDescriptor.deviceId == "GPU_B"
        out.resourceDescriptor.backend == "cpu"
        out.restoreOutcome.status == "RESTORED"
        (reqB.numericValue.toNumber ? reqB.numericValue.toNumber() : Number(reqB.numericValue)) == 250
        dev.statusId == "DbsStandstill"
    }
})

feature("ComputeServices.run#PreparedMathModel restores 220W and puts the device back when run#MathModel fails", {
    when() {
        return asUser("john.doe", () => {
            let err = null
            try {
                ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                    deviceId: "GPU_A",
                    deviceRuleSetId: "GpuTrainPrep",
                    mathModelId: "NON_EXISTENT_MODEL_ID",
                    runDevice: "Y"
                }).call()
            } catch (e) {
                err = String(e)
            }
            if (!err && ec.message.hasError()) {
                err = ec.message.getErrorsString()
                ec.message.clearErrors()
            }
            const {reqA, obsA} = lib.system(() => ({
                reqA: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_REQ").useCache(false).one(),
                obsA: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_OBS").useCache(false).one()
            }))
            return {err, dev: deviceOf("GPU_A"), reqA, obsA}
        })
    },
    then({err, dev, reqA, obsA}) {
        err != null
        (reqA.numericValue.toNumber ? reqA.numericValue.toNumber() : Number(reqA.numericValue)) == 220
        (obsA.numericValue.toNumber ? obsA.numericValue.toNumber() : Number(obsA.numericValue)) == 220
        dev.statusId == "DbsStandstill"
    }
})

feature("A check refuses a device below its bound and puts it back at standstill", {
    when() {
        const setBound = value => lib.system(() => ec.service.sync().name("update#moqui.math.Parameter")
            .parameters({parameterId: "CFG_GPU_READONLY_MEM", numericValue: value}).call())
        setBound(1e12)
        let err = null
        try {
            err = asUser("john.doe", () => {
                try {
                    ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel")
                        .parameters({deviceId: "GPU_A", deviceRuleSetId: "GpuTrainReadOnly"}).call()
                    return ec.message.hasError() ? ec.message.getErrorsString() : null
                } catch (e) {
                    return String(e) + ec.message.getErrorsString()
                } finally {
                    ec.message.clearErrors()
                }
            })
        } finally {
            setBound(1073741824)
        }
        return {err, dev: deviceOf("GPU_A")}
    },
    then({err, dev}) {
        err != null && err.includes("ASSERTION_FAILED: GpuFreeBytes min")
        dev.statusId == "DbsStandstill"
        dev.deviceRuleSetId == null
    }
})

feature("A device whose restore failed stays in error stop until an operator reconciles it", {
    when() {
        const claim = () => asUser("john.doe", () => call("moqui.device.ComputeServices.claim#ComputeDevice",
            {deviceId: "GPU_B", deviceRuleSetId: "GpuTrainPrepB"}))
        const first = claim()
        const failed = asUser("john.doe", () => call("moqui.device.ComputeServices.release#ComputeDevice",
            {deviceId: "GPU_B", previousStatusId: first.out.previousStatusId, claimGeneration: first.out.claimGeneration,
             restoreFailed: true}))
        const stopped = deviceOf("GPU_B")
        const refused = claim()
        const notHeld = asUser("john.doe", () => call("moqui.device.ComputeServices.synchronize#ReservedDevice",
            {deviceId: "GPU_B", writeDesired: false, claimGeneration: first.out.claimGeneration}))
        const reconciled = asUser("john.doe", () => call("moqui.device.ComputeServices.reconcile#ComputeDevice",
            {deviceId: "GPU_B", note: "power limit read back at 250 W"}))
        const again = claim()
        asUser("john.doe", () => call("moqui.device.ComputeServices.release#ComputeDevice",
            {deviceId: "GPU_B", previousStatusId: again.out?.previousStatusId, claimGeneration: again.out?.claimGeneration}))
        const notStopped = asUser("john.doe", () => call("moqui.device.ComputeServices.reconcile#ComputeDevice",
            {deviceId: "GPU_B", note: "nothing to do"}))
        return {first, failed, stopped, refused, notHeld, reconciled, again, notStopped, after: deviceOf("GPU_B")}
    },
    then({first, failed, stopped, refused, notHeld, reconciled, again, notStopped, after}) {
        first.out.previousStatusId == "DbsStandstill"
        failed.out.released == true
        stopped.statusId == "DbsErrorStop"
        refused.error.includes("DEVICE_RESTORE_FAILED")
        notHeld.error.includes("not held by a preparation")
        reconciled.out.reconciled == true
        again.out.previousStatusId == "DbsStandstill"
        notStopped.error.includes("not to reconcile")
        after.statusId == "DbsStandstill"
    }
})

feature("An NVIDIA request reads through nvidia-smi and never falls back to the simulated driver", {
    when() {
        const read = deviceId => asUser("john.doe", () => call("moqui.device.ComputeServices.run#NvidiaRequest",
            {device: {deviceId}, request: {requestName: "AccPreRead", requestTypeEnumId: "DrtRead"},
             requestItemList: [{parameterId: "GPU_A_TEMP", query: "gpu:temperature_c"}]}))
        return {gpu: read("GPU_A"), noUuid: read("RT_A")}
    },
    then({gpu, noUuid}) {
        // GPU_A's uuid names no GPU of this machine: nvidia-smi is missing, or finds no such GPU
        gpu.error.includes("nvidia-smi")
        noUuid.error.includes("has no PhysicalDevice uuid")
    }
})

feature("A late release, write or restore of a claim that a reconciliation passed changes nothing (fencing token)", {
    when() {
        const claim = () => asUser("john.doe", () => call("moqui.device.ComputeServices.claim#ComputeDevice",
            {deviceId: "GPU_B", deviceRuleSetId: "GpuTrainPrepB"}))
        const a = claim()
        // A stops; an operator reconciles the device; B claims it
        asUser("john.doe", () => call("moqui.device.ComputeServices.reconcile#ComputeDevice",
            {deviceId: "GPU_B", note: "preparation A does not answer"}))
        const b = claim()
        const held = deviceOf("GPU_B")
        // A wakes up: its release, twin restore, synchronization and device write are all refused
        const lateRelease = asUser("john.doe", () => call("moqui.device.ComputeServices.release#ComputeDevice",
            {deviceId: "GPU_B", previousStatusId: a.out.previousStatusId, claimGeneration: a.out.claimGeneration}))
        const lateRestore = asUser("john.doe", () => call("moqui.device.ComputeServices.restore#ClaimedParameters",
            {deviceId: "GPU_B", claimGeneration: a.out.claimGeneration,
             snapshots: [{parameterId: "GPU_B_PWR_REQ", numericValue: 999}]}))
        const lateSync = asUser("john.doe", () => call("moqui.device.ComputeServices.synchronize#ReservedDevice",
            {deviceId: "GPU_B", writeDesired: true, claimGeneration: a.out.claimGeneration}))
        const lateWrite = asUser("john.doe", () => call("moqui.device.ComputeServices.run#ComputeRequest",
            {device: {deviceId: "GPU_B"}, request: {requestName: "AccSetLimitB", requestTypeEnumId: "DrtWrite"},
             requestItemList: [{parameterId: "GPU_B_PWR_REQ", query: "gpu:power_limit:requested"}],
             claimGeneration: a.out.claimGeneration}))
        const noGeneration = asUser("john.doe", () => call("moqui.device.ComputeServices.run#ComputeRequest",
            {device: {deviceId: "GPU_B"}, request: {requestName: "AccSetLimitB", requestTypeEnumId: "DrtWrite"},
             requestItemList: [{parameterId: "GPU_B_PWR_REQ", query: "gpu:power_limit:requested"}]}))
        const stillHeld = deviceOf("GPU_B")
        const req = lib.system(() => ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_B_PWR_REQ")
            .useCache(false).one())
        const released = asUser("john.doe", () => call("moqui.device.ComputeServices.release#ComputeDevice",
            {deviceId: "GPU_B", previousStatusId: b.out.previousStatusId, claimGeneration: b.out.claimGeneration}))
        return {a, b, held, lateRelease, lateRestore, lateSync, lateWrite, noGeneration, stillHeld, req, released,
            after: deviceOf("GPU_B")}
    },
    then({a, b, held, lateRelease, lateRestore, lateSync, lateWrite, noGeneration, stillHeld, req, released, after}) {
        // a claim and a reconciliation each take the next generation
        Number(b.out.claimGeneration) == Number(a.out.claimGeneration) + 2
        Number(held.claimGeneration) == Number(b.out.claimGeneration)
        lateRelease.error.includes("DEVICE_CLAIM_STALE")
        lateRestore.error.includes("DEVICE_CLAIM_STALE")
        lateSync.error.includes("DEVICE_CLAIM_STALE")
        lateWrite.error.includes("DEVICE_CLAIM_STALE")
        noGeneration.error.includes("needs the claimGeneration")
        stillHeld.statusId == "DbsRun"
        Number(req.numericValue) != 999
        released.out.released == true
        after.statusId == "DbsStandstill"
    }
})

// two rules on one parameter, and a rule that does not call the device, written for these features
const extraRules = () => lib.system(() => {
    const put = (entity, fields) => ec.entity.makeValue(entity).setAll(fields).createOrUpdate()
    put("moqui.device.DeviceConfig", {deviceConfigId: "CFG_GPU_TRAIN_160W", configName: "GPU Train 160W", deviceTypeEnumId: "DtGPU"})
    put("moqui.math.Parameter", {parameterId: "CFG_GPU_TRAIN_160W_PWR", deviceConfigId: "CFG_GPU_TRAIN_160W",
        parameterDefId: "GpuPowerLimit", parameterAlias: "requested", numericValue: 160})
    for (const [setId, name] of [["GpuTwoStep", "Two power steps"], ["GpuNoRun", "A rule without the device"]])
        put("moqui.device.DeviceRuleSet", {deviceRuleSetId: setId, purposeEnumId: "DrspConfiguration", deviceId: "AI_LAB",
            ruleSetName: name, fromDate: "2026-01-01 00:00:00"})
    const rule = (id, setId, config, extra) => put("moqui.device.DeviceRule", Object.assign({deviceRuleId: id,
        deviceRuleSetId: setId, deviceId: "GPU_A", deviceConfigId: config, ruleTypeEnumId: "DrtApplyConfig", ruleName: id,
        priority: 1, floatingPointTolerance: 1.0, fromDate: "2026-01-01 00:00:00"}, extra || {}))
    rule("GpuTwoStep_180", "GpuTwoStep", "CFG_GPU_TRAIN_180W")
    rule("GpuTwoStep_160", "GpuTwoStep", "CFG_GPU_TRAIN_160W", {parentRuleId: "GpuTwoStep_180", priority: 2})
    rule("GpuNoRun_Root", "GpuNoRun", "CFG_GPU_TRAIN_180W", {runDevice: "N"})
})
const numberOf = v => v == null ? null : (v.toNumber ? v.toNumber() : Number(v))
const parameter = id => lib.system(() =>
    ec.entity.find("moqui.math.Parameter").condition("parameterId", id).useCache(false).one())

feature("A parameter changed by two rules (220->180->160) is restored to its value before the first and verified against it", {
    when() {
        extraRules()
        const prep = asUser("john.doe", () => call("moqui.device.ComputeServices.run#PreparedMathModel",
            {deviceId: "GPU_A", deviceRuleSetId: "GpuTwoStep", runDevice: "Y"}))
        return {prep, req: parameter("GPU_A_PWR_REQ"), obs: parameter("GPU_A_PWR_OBS"), dev: deviceOf("GPU_A")}
    },
    then({prep, req, obs, dev}) {
        prep.error == null
        prep.out.restoreOutcome.status == "RESTORED"
        prep.out.restoreOutcome.verifiedCount == 1
        numberOf(req.numericValue) == 220
        numberOf(obs.numericValue) == 220
        dev.statusId == "DbsStandstill"
    }
})

feature("A rule with runDevice N does not call the device, and a model is not run without its configuration", {
    when() {
        extraRules()
        const withModel = asUser("john.doe", () => call("moqui.device.ComputeServices.run#PreparedMathModel",
            {deviceId: "GPU_A", deviceRuleSetId: "GpuNoRun", mathModelId: "prep_candle_linear", runDevice: "Y"}))
        const alone = asUser("john.doe", () => call("moqui.device.ComputeServices.run#PreparedMathModel",
            {deviceId: "GPU_A", deviceRuleSetId: "GpuNoRun", runDevice: "Y"}))
        return {withModel, alone, req: parameter("GPU_A_PWR_REQ"), dev: deviceOf("GPU_A")}
    },
    then({withModel, alone, req, dev}) {
        withModel.error.includes("ADMISSION_FAILED") && withModel.error.includes("GpuNoRun_Root")
        alone.out.skippedRules.includes("GpuNoRun_Root")
        alone.out.restoreOutcome.status == "SKIPPED"
        numberOf(req.numericValue) == 220
        dev.statusId == "DbsStandstill"
    }
})
