// MR-Moqui component regression tests. The OpenVLA contract checks use inference_test_url pointing at a local fixture
// server, and the ONNX planner checks need trajectory_native_test with a binary built with the onnx feature and
// ORT_DYLIB_PATH set (see test/README.md).
spec({
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        ec.artifactExecution.enableAuthz()
    }
})

const failure = run => {
    try {
        run()
        return ec.message.hasError() ? String(ec.message.getErrorsString()) : null
    } catch (error) {
        return String(error && error.message ? error.message : error)
    }
}

feature("the canonical gateway scenario and HVAC whitelist load", {
    when() {
        return {
            gateway: ec.entity.find("moqui.device.PhysicalDevice").condition("deviceId", "GW_EDGE_01").one(),
            items: ec.entity
                .find("moqui.device.DeviceRequestItem")
                .condition("requestName", "HVAC_DEMO_LiveParametersWrite")
                .count(),
            parameter: ec.entity.find("moqui.math.Parameter").condition("parameterId", "TestPlcReferenceParam").one()
        }
    },
    then(out) {
        out.gateway != null
        out.items == 20
        out.parameter.numericValue == 300
    }
})

feature("configuration dry run preserves device values", {
    when() {
        const before = ec.entity.find("moqui.math.Parameter").condition("parameterId", "TestPlcReferenceParam").one().numericValue
        const output = call("moqui.device.DeviceServices.apply#DeviceConfig", {
            deviceId: "VIRTUAL_PLC_01",
            deviceConfigId: "TestPlcGatewayConfig1",
            dryRun: true
        })
        const after = ec.entity.find("moqui.math.Parameter").condition("parameterId", "TestPlcReferenceParam").one().numericValue
        return {before, after, output}
    },
    then(out) {
        out.after == out.before
        out.output.sourceParameterCount == 2
    }
})

feature("a configuration refuses a device of another type", {
    allowMessageErrors: true,
    when() {
        return {
            message: failure(() =>
                call("moqui.device.DeviceServices.apply#DeviceConfig", {
                    deviceId: "GW_EDGE_01",
                    deviceConfigId: "TestPlcGatewayConfig1"
                })
            )
        }
    },
    then(out) {
        out.message.includes("is not compatible with DeviceConfig [TestPlcGatewayConfig1]")
    }
})

feature("a rule set renders as one recipe file per priority", {
    when() {
        return call("moqui.device.DeviceServices.get#DeviceConfigExportFiles", {deviceRuleSetId: "TestPlcGatewayRuleSet1"})
    },
    then(out) {
        out.files.length == 1
        out.files[0].name == "Test PLC Gateway Rule Set_p10.txt"
        out.files[0].rowCount == 2
        out.files[0].content.split("\n")[0].startsWith("dev.PLC_RECIPE_REFERENCE:=250")
        out.files[0].content.split("\n")[1] == "dev.PLC_RECIPE_STATE:=AUTO"
    }
})

feature("a trajectory point that pauses for a time is refused by the recipe export, not cut to a break point", {
    allowMessageErrors: true,
    when() {
        // D12 the PLC recipe has isBreakPoint but no duration: a timed pause must not lose its duration
        const point = () => ec.entity.find("moqui.math.TrajectoryPoint")
            .condition("approximatedFunctionId", "TestPlcTrajectory01").condition("approximatedFunctionSampleId", "TestPlcTrajPt2").one()
        const value = point()
        const before = value.breakDurationMicros
        value.set("breakDurationMicros", 250000); value.update()
        try {
            return {message: failure(() => call("moqui.device.DeviceServices.get#DeviceConfigExportFiles", {deviceRuleSetId: "TestPlcTrajectoryRuleSet1"}))}
        } finally {
            ec.message.clearErrors()
            const back = point(); back.set("breakDurationMicros", before); back.update()
        }
    },
    then(out) {
        out.message.includes("TestPlcTrajPt2 pauses 250000 µs")
        out.message.includes("no field for a timed pause")
    }
})

feature("a rule set with a trajectory renders the trajectory points of the former gateway export", {
    when() {
        return call("moqui.device.DeviceServices.get#DeviceConfigExportFiles", {deviceRuleSetId: "TestPlcTrajectoryRuleSet1"})
    },
    then(out) {
        out.files.length == 1
        out.files[0].name == "TestPlcTrajectoryRuleSet_p01.txt"
        out.files[0].content.includes("Trajectory.trajectoryId:=TestPlcTrajectory01")
        out.files[0].content.includes("Trajectory.pointCount:=2")
        out.files[0].content.includes("Trajectory.points[0].isBreakPoint:=FALSE")
        out.files[0].content.includes("Trajectory.points[1].isBreakPoint:=TRUE")
        out.files[0].content.includes("Trajectory.points[0].sequenceNum:=1")
        out.files[0].content.includes("Trajectory.points[0].pos.v[0]:=100")
        out.files[0].content.includes("Trajectory.points[1].pos.v[2]:=350")
        out.files[0].content.includes("Trajectory.points[0].timeOffsetMs:=500")
        out.files[0].content.includes("Trajectory.points[1].timeOffsetMs:=1000.5")
        out.files[0].content.includes("Trajectory.points[0].bufferMode:=3")
        out.files[0].content.includes("Trajectory.points[0].transitionMode:=0")
        out.files[0].content.includes("Trajectory.points[0].blendingMode:=10")
        out.files[0].content.includes("Trajectory.points[1].blendingMode:=0")
    }
})

feature("the trajectory generator checks a pose as the Groovy class did", {
    when() {
        const generator = ec.getTool("TrajectoryGenerator")
        return {
            pose: generator.normalizePoseVector([1, "2.5", 3, 4, 5, 6], "startPose"),
            short: failure(() => generator.normalizePoseVector([1, 2, 3, 4, 5], "goalPose")),
            text: failure(() => generator.normalizePoseVector([1, 2, 3, 4, 5, "x"], "goalPose")),
            numbers: generator.normalizeNumberList(["1", 2], "center", 2),
            none: generator.normalizeNumberList(null, "center", 2),
            image: (() => {
                const location = "/tmp/moqui-trajectory-image.bin"
                ec.resource.getLocationReference(location).putBytes(new Uint8Array([0, 255, 16]))
                try {
                    return generator.imageBase64(location)
                } finally {
                    ec.resource.getLocationReference(location).delete()
                }
            })()
        }
    },
    then(out) {
        out.pose.length == 6
        out.pose[1] == 2.5
        out.short.includes("goalPose must contain exactly 6 numeric values, found 5.")
        out.text.includes("goalPose[5] must be numeric, found value 'x'.")
        out.numbers.length == 2
        String(out.numbers[0]) == "1"
        out.none == null
        out.image == "AP8Q"
    }
})

feature("the planner refuses a pose that is not six numbers before it runs the model", {
    allowMessageErrors: true,
    when() {
        const runsBefore = ec.entity.find("moqui.math.MathModelRun").condition("mathModelId", "TrjPlannerMlp6DofV1").count()
        const message = failure(() =>
            call("moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner", {
                mathModelId: "TrjPlannerMlp6DofV1",
                startPose: [0, 0, 0, 0, 0],
                goalPose: [1, 0, 0, 0, 0, 0]
            })
        )
        const runsAfter = ec.entity.find("moqui.math.MathModelRun").condition("mathModelId", "TrjPlannerMlp6DofV1").count()
        return {message, runsBefore, runsAfter}
    },
    then(out) {
        out.message.includes("startPose must contain exactly 6 numeric values, found 5.")
        out.runsAfter == out.runsBefore
    }
})

feature("the ONNX planner persists the waypoints of the bundled model", {
    ignore: !System.getProperty("trajectory_native_test"),
    when() {
        const generator = ec.getTool("TrajectoryGenerator")
        generator.clear()
        const loadsBefore = generator.loadCount()
        const parameters = {mathModelId: "TrjPlannerMlp6DofV1", startPose: [0, 0, 0, 0, 0, 0], goalPose: [1, 2, 3, 0, 0, 0]}
        const result = call("moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner", parameters)
        call("moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner", parameters)
        // TM16 the movement lasts what was asked, whatever the inference took
        const slow = call("moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner",
            Object.assign({durationMicros: 2500000}, parameters))
        const lastTime = id => Math.max(...ec.entity.find("moqui.math.TrajectoryPoint").condition("approximatedFunctionId", id)
            .list().map(p => Number(p.pointTimeOffsetMicros)))
        const find = entityName => ec.entity.find(entityName).condition("approximatedFunctionId", result.approximatedFunctionId)
        return {
            result,
            loads: generator.loadCount() - loadsBefore,
            sessions: generator.sessionCount(),
            approximation: find("moqui.math.ApproximatedFunction").one(),
            samples: find("moqui.math.ApproximatedFunctionSample").count(),
            points: find("moqui.math.TrajectoryPoint").count(),
            run: ec.entity.find("moqui.math.MathModelRun").condition("mathModelRunId", result.mathModelRunId).one(),
            perf: ec.entity.find("moqui.math.MathModelPerf").condition("mathModelPerfId", result.mathModelPerfId).one(),
            data: ec.entity.find("moqui.math.MathModelData").condition("generatedByRunId", result.mathModelRunId).count(),
            last: lastTime(result.approximatedFunctionId), lastSlow: lastTime(slow.approximatedFunctionId),
            latency: Number(ec.entity.find("moqui.math.MathModelPerf").condition("mathModelPerfId", slow.mathModelPerfId).one().inferenceLatencyMicros)
        }
    },
    then(out) {
        out.approximation.interpolationEnumId == "AfiAIPath"
        out.samples > 1
        out.points == out.samples
        out.run.hasError == "N"
        JSON.parse(out.run.results).waypointCount == out.samples
        out.perf != null
        out.data == 3
        out.loads == 1
        out.sessions == 1
        out.last == 1000000 && out.lastSlow == 2500000
        out.latency >= 0 && out.latency != 2500000
    }
})

feature("OpenVLA sends the exact binary image and the key of the provider", {
    ignore: !System.getProperty("inference_test_url"),
    when() {
        const location = "/tmp/moqui-openvla-contract.bin"
        ec.resource.getLocationReference(location).putBytes(new Uint8Array([0, 255, 16]))
        call("store#moqui.device.DeviceContent", {
            deviceContentId: "OpenVlaContractImage",
            deviceId: "VIRTUAL_PLC_01",
            contentTypeEnumId: "DCntImage",
            contentLocation: location
        })
        return call("moqui.device.TrajectoryPlannerServices.run#OpenVla", {
            deviceId: "VIRTUAL_PLC_01",
            deviceContentId: "OpenVlaContractImage",
            prompt: "test",
            apiKey: "test key",
            openVlaBaseUrl: System.getProperty("inference_test_url") + "/"
        })
    },
    then(out) {
        out.modelId == "bytes:AP8Q"
        out.action[2] == 3
        out.unnormKey == "apiKey=test%20key"
    },
    cleanup() {
        call("delete#moqui.device.DeviceContent", {deviceContentId: "OpenVlaContractImage"})
        ec.resource.getLocationReference("/tmp/moqui-openvla-contract.bin").delete()
    }
})

feature("grounding persists vector data through the MR entity API", {
    ignore: !System.getProperty("inference_test_url"),
    when() {
        ec.resource.getLocationReference("/tmp/moqui-grounding-contract.bin").putBytes(new Uint8Array([0, 255, 16]))
        call("store#moqui.device.DeviceContent", {
            deviceContentId: "GroundingContractImage",
            deviceId: "VIRTUAL_PLC_01",
            contentTypeEnumId: "DCntImage",
            contentLocation: "/tmp/moqui-grounding-contract.bin"
        })
        const out = call("moqui.device.TrajectoryPlannerServices.run#OpenVlaGrounding", {
            deviceId: "VIRTUAL_PLC_01",
            deviceContentId: "GroundingContractImage",
            prompt: "test",
            openVlaBaseUrl: System.getProperty("inference_test_url"),
            saveResult: true,
            returnTargetPose: true
        })
        out.centerComponents = ec.entity.find("moqui.math.VectorComponent").condition("vectorId", out.centerVectorId).count()
        out.maxVector = ec.entity.find("moqui.math.Vector").condition("vectorId", out.boundingBoxMaxVectorId).one()
        return out
    },
    then(out) {
        out.centerVectorId != null
        out.targetPoseVectorId != null
        String(out.boundingBox[3]) == "4"
        out.goalPose.length == 6
        out.objectLabel == "fixture"
        out.coordinateSystem == "image-pixel"
        out.centerComponents == 2
        out.maxVector.name == "bbox_max_VIRTUAL_PLC_01"
        out.maxVector.vectorSpaceEnumId == "EuclideanSpace2D"
    },
    cleanup() {
        call("delete#moqui.device.DeviceContent", {deviceContentId: "GroundingContractImage"})
        ec.resource.getLocationReference("/tmp/moqui-grounding-contract.bin").delete()
    }
})

feature("OpenVLA errors do not produce a success response", {
    ignore: !System.getProperty("inference_test_url"),
    allowMessageErrors: true,
    when() {
        return {
            message: failure(() =>
                call("moqui.device.TrajectoryPlannerServices.call#OpenVla", {
                    openVlaLocation: System.getProperty("inference_test_url") + "/fail",
                    instruction: "test",
                    image_base64: "AP8Q"
                })
            )
        }
    },
    then(out) {
        out.message != null
    }
})

const WT = "moqui.device.TrajectoryPlannerServices.get#WaypointTimes"
feature("a trajectory of the ONNX planner renders as a recipe as it was saved", {
    ignore: !System.getProperty("trajectory_native_test"),
    when() {
        // A1 the samples of the planner reach the recipe export untouched: one-based, in order, every point
        const result = call("moqui.device.TrajectoryPlannerServices.run#RobotArmTrajectoryPlanner",
            {mathModelId: "TrjPlannerMlp6DofV1", startPose: [0, 0, 0, 0, 0, 0], goalPose: [1, 2, 3, 0, 0, 0]})
        const functionId = result.approximatedFunctionId
        const samples = ec.entity.find("moqui.math.ApproximatedFunctionSample").condition("approximatedFunctionId", functionId)
            .orderBy("sequenceNum").list().map(s => s)
        const coordinate = (vectorId, k) => String(ec.entity.find("moqui.math.VectorComponent").condition("vectorId", vectorId)
            .condition("dimensionIndex", k).one().realValue)
        const time = sampleId => String(ec.entity.find("moqui.math.TrajectoryPoint").condition("approximatedFunctionId", functionId)
            .condition("approximatedFunctionSampleId", sampleId).one().pointTimeOffsetMicros)
        const create = (entityName, fields) => ec.entity.makeValue(entityName).setAll(fields).create()
        create("moqui.device.DeviceConfig", {deviceConfigId: "TestPlannerRecipeConfig", configName: "Planner recipe",
            deviceTypeEnumId: "DtPLC", approximatedFunctionId: functionId})
        create("moqui.device.DeviceRuleSet", {deviceRuleSetId: "TestPlannerRecipeRuleSet", ruleSetName: "PlannerRecipe",
            purposeEnumId: "DrspProcess", deviceId: "VIRTUAL_PLC_01"})
        create("moqui.device.DeviceRule", {deviceRuleId: "TestPlannerRecipeRule", deviceRuleSetId: "TestPlannerRecipeRuleSet",
            deviceConfigId: "TestPlannerRecipeConfig", deviceId: "VIRTUAL_PLC_01", ruleTypeEnumId: "DrtApplyConfig",
            ruleName: "Apply the planned trajectory", priority: 1})
        const files = call("moqui.device.DeviceServices.get#DeviceConfigExportFiles", {deviceRuleSetId: "TestPlannerRecipeRuleSet"}).files
        const lines = Object.fromEntries(files[0].content.split("\n").filter(l => l.includes(":=")).map(l => l.split(":=")))
        const first = samples[0], last = samples[samples.length - 1]
        return {
            files: files.length, lines, n: samples.length, functionId,
            sequences: samples.map(s => Number(s.sequenceNum)),
            firstX: coordinate(first.sampleVectorId, 0), lastZ: coordinate(last.sampleVectorId, 2),
            firstCode: first.sampleCode, lastType: last.sampleTypeEnumId, firstType: first.sampleTypeEnumId,
            middleTimes: samples.map(s => time(s.approximatedFunctionSampleId)),
            pointIndexes: Object.keys(lines).filter(k => /^Trajectory\.points\[\d+\]\.sequenceNum$/.test(k))
                .map(k => Number(k.match(/\[(\d+)\]/)[1])).sort((a, b) => a - b)
        }
    },
    then(out) {
        out.files == 1
        out.sequences.every((s, i) => s == i + 1)
        out.firstCode == "WP0001" && out.firstType == "AfstStartPoint" && out.lastType == "AfstEndPoint"
        out.lines["Trajectory.trajectoryId"] == out.functionId
        out.lines["Trajectory.pointCount"] == String(out.n)
        out.pointIndexes.join(",") == out.sequences.map(s => s - 1).join(",")
        out.lines["Trajectory.points[0].sequenceNum"] == "1"
        Number(out.lines["Trajectory.points[0].pos.v[0]"]) == Number(out.firstX)
        Number(out.lines[`Trajectory.points[${out.n - 1}].pos.v[2]`]) == Number(out.lastZ)
        out.lines["Trajectory.points[0].timeOffsetMs"] == "0"
        out.lines[`Trajectory.points[${out.n - 1}].timeOffsetMs`] == "1000"
        out.middleTimes[out.n - 1] == "1000000"
    }
})

feature("waypoints are spread over the movement in whole microseconds, ending exactly at its duration", {
    when() {
        const times = (n, d = 1000000) => call(WT, {waypointCount: n, durationMicros: d}).times.map(Number)
        const steps = t => t.slice(1).map((x, i) => x - t[i])
        return Object.fromEntries([2, 61, 1001, 2001, 8001].map(n => [n, times(n)]).concat([
            ["one", times(1)], ["tight", times(4, 3)], ["steps61", steps(times(61))], ["steps8001", steps(times(8001))],
            ["whole", [2, 61, 1001, 2001, 8001].every(n => times(n).every(Number.isInteger))]
        ]))
    },
    then(out) {
        out[2].join(",") == "0,1000000"
        out[61][0] == 0 && out[61][60] == 1000000 && out[61][1] == 16667 && out[61][30] == 500000
        out[1001][1] == 1000 && out[1001][1000] == 1000000
        out[2001][1] == 500 && out[2001][2000] == 1000000
        out[8001][1] == 125 && out[8001][8000] == 1000000
        out.one.join(",") == "0"
        out.tight.join(",") == "0,1,2,3"
        out.steps61.every(s => s == 16666 || s == 16667)
        out.steps8001.every(s => s == 125)
        out.whole
    }
})

feature("waypoint times are rounded in whole numbers, exact past 2^53", {
    when() {
        // A3 k·D = 7205759403792792 is past 2^53: a float division gives 1441151880758559, the exact value ends in 8
        const t = call(WT, {waypointCount: 6, durationMicros: 1801439850948198}).times.map(String)
        const half = call(WT, {waypointCount: 3, durationMicros: 3}).times.map(Number)
        return {t, half}
    },
    then(out) {
        out.t[4] == "1441151880758558"
        out.t[5] == "1801439850948198" && out.t[0] == "0"
        // a half rounds up, as Math.round did: 1.5 gives 2
        out.half.join(",") == "0,2,3"
    }
})

feature("a waypoint limit that is not a whole number of 1 or more is refused, not switched off", {
    allowMessageErrors: true,
    when() {
        // A10 the limit comes from the conf only: each wrong value refuses the call instead of lifting the limit
        const SEL = "moqui-device@trajectory-waypoint-max"
        const tried = (limit, n) => withConf(SEL, limit, () => {
            try { return failure(() => call(WT, {waypointCount: n, durationMicros: 1000})) } finally { ec.message.clearErrors() }
        })
        const passed = withConf(SEL, "2", () => call(WT, {waypointCount: 2, durationMicros: 1000}).times.join(","))
        return {bad: tried("bad", 3), blank: tried("", 3), half: tried("2.5", 3), zero: tried("0", 3),
            negative: tried("-3", 3), over: tried("2", 3), passed}
    },
    then(out) {
        out.bad.includes('is "bad"') && out.bad.includes("whole number of 1 or more")
        out.blank.includes("whole number of 1 or more")
        out.half.includes('"2.5"') && out.zero.includes('"0"') && out.negative.includes('"-3"')
        out.over.includes("more than the 2 of moqui-device@trajectory-waypoint-max")
        out.passed == "0,1000"
    }
})

feature("waypoint times are refused when no waypoint, no duration or too little resolution", {
    allowMessageErrors: true,
    when() {
        // each refusal alone: the errors of one call cleared before the next
        const refused = (n, d) => {
            try { return failure(() => call(WT, {waypointCount: n, durationMicros: d})) } finally { ec.message.clearErrors() }
        }
        return {none: refused(0, 1000000), zero: refused(2, 0), negative: refused(2, -5), tight: refused(5, 3),
            // A3 more waypoints than trajectory-waypoint-max: refused before any list is made
            many: refused(100001, 1000000000)}
    },
    then(out) {
        out.many.includes("trajectory-waypoint-max")
        out.none.includes("No waypoint")
        out.zero.includes("positive whole number") && out.negative.includes("positive whole number")
        out.tight.includes("do not fit in 3 µs")
    }
})
