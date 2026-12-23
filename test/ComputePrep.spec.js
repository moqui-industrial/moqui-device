const lib = ec.resource.script("component://moqui-device/test/Devices/DevicesSpecLib.js")
const {users, ensureUsers, asUser} = lib

spec({
    setupSpec() {
        ensureUsers()
    }
})

feature("ComputeServices.run#PreparedMathModel prepares 220->180->220 and releases reservation", {
    when() {
        return asUser("john.doe", () => {
            const out = ec.service.sync().name("moqui.device.ComputeServices.run#PreparedMathModel").parameters({
                deviceId: "GPU_A",
                deviceRuleSetId: "GpuTrainPrep",
                runDevice: "Y"
            }).call()
            const {res, obs} = lib.system(() => ({
                res: ec.entity.find("moqui.device.DeviceReservation").condition("deviceId", "GPU_A").useCache(false).one(),
                obs: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_OBS").useCache(false).one()
            }))
            return {out, res, obs}
        })
    },
    then({out, res, obs}) {
        out.preparationId != null
        out.resourceDescriptor.backend == "cpu"
        out.restoreOutcome.status == "RESTORED"
        out.restoreOutcome.verifiedCount >= 1
        (obs.numericValue.toNumber ? obs.numericValue.toNumber() : Number(obs.numericValue)) == 220
        res.statusId == "DrsReleased"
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

feature("ComputeServices.run#PreparedMathModel refuses runDevice=N physical writes and releases cleanly", {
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

feature("Only one concurrent transaction acquires a device reservation", {
    when() {
        const outcomes = parallel(2, (threadNum) => {
            const helpers = ec.resource.script("component://moqui-device/test/Devices/DevicesSpecLib.js")
            return helpers.asUser("john.doe", () => {
                const ownerToken = "CONCURRENT_" + threadNum
                try {
                    const out = ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation")
                        .parameters({deviceId: "GPU_A", ownerToken, ttlSeconds: 300}).call()
                    if (!ec.message.hasError()) return {ownerToken, version: Number(out.reservationVersion)}
                    const error = ec.message.getErrorsString()
                    ec.message.clearErrors()
                    return {error}
                } catch (e) {
                    const error = String(e) + ec.message.getErrorsString()
                    ec.message.clearErrors()
                    return {error}
                }
            })
        }, {}, {transaction: false})
        const winners = outcomes.filter(o => o.version > 0)
        for (const winner of winners) {
            asUser("john.doe", () => ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation")
                .parameters({deviceId: "GPU_A", ownerToken: winner.ownerToken, reservationVersion: winner.version}).call())
        }
        return {winners, busy: outcomes.filter(o => String(o.error).includes("DEVICE_BUSY"))}
    },
    then({winners, busy}) {
        winners.length == 1
        busy.length == 1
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
            const {res, reqB} = lib.system(() => ({
                res: ec.entity.find("moqui.device.DeviceReservation").condition("deviceId", "GPU_B").useCache(false).one(),
                reqB: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_B_PWR_REQ").useCache(false).one()
            }))
            return {out, res, reqB}
        })
    },
    then({out, res, reqB}) {
        out.preparationId != null
        out.mathModelRunId != null
        out.mathOutcome.status == "Solved"
        out.mathOutcome.engine == "MmsmCandle"
        out.resourceDescriptor.deviceId == "GPU_B"
        out.resourceDescriptor.backend == "cpu"
        out.restoreOutcome.status == "RESTORED"
        (reqB.numericValue.toNumber ? reqB.numericValue.toNumber() : Number(reqB.numericValue)) == 250
        res.statusId == "DrsReleased"
    }
})

feature("ComputeServices.run#PreparedMathModel restores 220W and releases reservation when run#MathModel fails", {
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
            const {res, reqA, obsA} = lib.system(() => ({
                res: ec.entity.find("moqui.device.DeviceReservation").condition("deviceId", "GPU_A").useCache(false).one(),
                reqA: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_REQ").useCache(false).one(),
                obsA: ec.entity.find("moqui.math.Parameter").condition("parameterId", "GPU_A_PWR_OBS").useCache(false).one()
            }))
            return {err, res, reqA, obsA}
        })
    },
    then({err, res, reqA, obsA}) {
        err != null
        (reqA.numericValue.toNumber ? reqA.numericValue.toNumber() : Number(reqA.numericValue)) == 220
        (obsA.numericValue.toNumber ? obsA.numericValue.toNumber() : Number(obsA.numericValue)) == 220
        res.statusId == "DrsReleased"
    }
})

feature("A check refuses a device below its bound, releases it, and the preparation is recorded", {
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
        const {res, runs} = lib.system(() => ({
            res: ec.entity.find("moqui.device.DeviceReservation").condition("deviceId", "GPU_A").useCache(false).one(),
            runs: ec.entity.find("moqui.device.DevicePreparationRun").condition("deviceId", "GPU_A")
                .condition("deviceRuleSetId", "GpuTrainReadOnly").orderBy("-createdDate").useCache(false).list()
        }))
        return {err, res, failed: runs.find(r => r.mathStatus === "FAILED")}
    },
    then({err, res, failed}) {
        err != null && err.includes("ASSERTION_FAILED: GpuFreeBytes min")
        res.statusId == "DrsReleased"
        failed != null
        failed.errorMessage.includes("ASSERTION_FAILED")
    }
})

feature("A reservation that expired without a release is reconciled before the device is reserved again", {
    when() {
        const acquire = owner => asUser("john.doe", () => {
            try {
                const out = ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation")
                    .parameters({deviceId: "GPU_B", ownerToken: owner, ttlSeconds: 300}).call()
                const error = ec.message.hasError() ? ec.message.getErrorsString() : null
                ec.message.clearErrors()
                return error ? {error} : {version: Number(out.reservationVersion)}
            } catch (e) {
                const error = String(e) + ec.message.getErrorsString()
                ec.message.clearErrors()
                return {error}
            }
        })
        const first = acquire("EXPIRING")
        lib.system(() => ec.service.sync().name("update#moqui.device.DeviceReservation")
            .parameters({deviceId: "GPU_B", expiresDate: ec.user.nowTimestamp}).call())
        const refused = acquire("NEXT")
        const reconciled = asUser("john.doe", () => ec.service.sync()
            .name("moqui.device.ComputeServices.reconcile#DeviceReservation")
            .parameters({deviceId: "GPU_B", note: "power limit read back at 250 W"}).call())
        const again = acquire("AFTER")
        asUser("john.doe", () => ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation")
            .parameters({deviceId: "GPU_B", ownerToken: "AFTER", reservationVersion: again.version}).call())
        return {first, refused, reconciled, again}
    },
    then({first, refused, reconciled, again}) {
        first.version > 0
        refused.error.includes("DEVICE_LEASE_EXPIRED")
        reconciled.reconciled == true
        again.version == first.version + 1
    }
})
