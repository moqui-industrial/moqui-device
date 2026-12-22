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
        Number(out.restoreOutcome.powerLimit) == 220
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

feature("DeviceReservation rejects concurrent owner while active", {
    when() {
        return asUser("john.doe", () => {
            ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation").parameters({
                deviceId: "GPU_A",
                ownerToken: "OWNER_1",
                ttlSeconds: 300
            }).call()
            let err = null
            try {
                ec.service.sync().name("moqui.device.ComputeServices.acquire#DeviceReservation").parameters({
                    deviceId: "GPU_A",
                    ownerToken: "OWNER_2",
                    ttlSeconds: 300
                }).call()
            } catch (e) {
                err = String(e)
            }
            if (!err && ec.message.hasError()) {
                err = ec.message.getErrorsString()
                ec.message.clearErrors()
            }
            ec.service.sync().name("moqui.device.ComputeServices.release#DeviceReservation").parameters({
                deviceId: "GPU_A",
                ownerToken: "OWNER_1"
            }).call()
            return {err}
        })
    },
    then({err}) {
        err != null && err.includes("DEVICE_BUSY")
    }
})
