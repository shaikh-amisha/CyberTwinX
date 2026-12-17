const Telemetry = require("../models/Telemetry");
const EndpointTwin = require("../models/EndpointTwin");
const IncidentTwin = require("../models/IncidentTwin");
const { getSummary } = require("../services/evidenceInvestigationService");
const { aggregateActiveIncidentRisk } = require("../services/incidentRiskService");
const BlockchainIntegrity = require("../models/BlockchainIntegrity");
const { getBlockchainConnection } = require("../services/blockchainService");


const getDashboardOverview = async (req, res) => {

    try {

        /*
         * =====================================================
         * 1. LATEST TELEMETRY
         * =====================================================
         */

        const latestTelemetry =
            await Telemetry.findOne()
                .sort({
                    timestamp: -1
                })
                .lean();


        if (!latestTelemetry) {

            return res.status(404).json({
                success: false,
                message: "No telemetry data available"
            });

        }


        const telemetry =
            latestTelemetry.telemetry || {};


        const agent =
            latestTelemetry.agent || {};


        /*
         * =====================================================
         * 2. ENDPOINT TWIN
         * =====================================================
         */

        let endpointTwin =
            await EndpointTwin.findOne({
                endpointId: agent.name
            })
            .sort({
                updatedAt: -1
            })
            .lean();


        /*
         * Fallback:
         * If endpointId does not exactly match the agent name,
         * use the most recently updated Endpoint Twin.
         */

        if (!endpointTwin) {

            endpointTwin =
                await EndpointTwin.findOne()
                    .sort({
                        updatedAt: -1
                    })
                    .lean();

        }


        /*
         * =====================================================
         * 3. ACTIVE INCIDENT
         * =====================================================
         */

        let activeIncident = null;


        if (endpointTwin?.endpointId) {

            activeIncident =
                await IncidentTwin.findOne({

                    endpointId:
                        endpointTwin.endpointId,

                    currentState: {
                        $nin: [
                            "RESOLVED",
                            "CONTAINED"
                        ]
                    }

                })
                .sort({
                    updatedAt: -1
                })
                .lean();

        }


        /*
         * Fallback:
         * If the Endpoint Twin did not give us a match,
         * find the newest active incident.
         */

        if (!activeIncident) {

            activeIncident =
                await IncidentTwin.findOne({

                    currentState: {
                        $nin: [
                            "RESOLVED",
                            "CONTAINED"
                        ]
                    }

                })
                .sort({
                    updatedAt: -1
                })
                .lean();

        }


        const incidentCount =
            await IncidentTwin.countDocuments();

        /*
         * Attack activity over the last 7 days. This is derived from
         * Incident Twin records so the dashboard chart reflects real
         * investigation activity rather than hardcoded values.
         */
        const activityEnd = new Date();
        activityEnd.setHours(23, 59, 59, 999);

        const activityStart = new Date(activityEnd);
        activityStart.setHours(0, 0, 0, 0);
        activityStart.setDate(activityStart.getDate() - 6);

        /*
         * Build the trend from real Incident Twin timestamps.
         * Mongoose timestamps provide createdAt and updatedAt.
         */
        const activityRows = await IncidentTwin.aggregate([
            {
                $project: {
                    activityDates: {
                        $concatArrays: [
                            {
                                $map: {
                                    input: { $ifNull: ["$timeline", []] },
                                    as: "item",
                                    in: "$$item.time"
                                }
                            },
                            {
                                $map: {
                                    input: { $ifNull: ["$lifecycle", []] },
                                    as: "item",
                                    in: "$$item.time"
                                }
                            },
                            {
                                $map: {
                                    input: { $ifNull: ["$evidence", []] },
                                    as: "item",
                                    in: "$$item.timestamp"
                                }
                            },
                            ["$createdAt"],
                            ["$updatedAt"]
                        ]
                    }
                }
            },
            { $unwind: "$activityDates" },
            {
                $match: {
                    activityDates: {
                        $gte: activityStart,
                        $lte: activityEnd
                    }
                }
            },
            {
                $project: {
                    activityDate: {
                        $dateToString: {
                            format: "%Y-%m-%d",
                            date: "$activityDates"
                        }
                    }
                }
            },
            {
                $group: {
                    _id: "$activityDate",
                    count: { $sum: 1 }
                }
            }
        ]);

        const activityMap = new Map(
            activityRows.map(row => [
                row._id,
                Number(row.count || 0)
            ])
        );

        const attackActivity = Array.from(
            { length: 7 },
            (_, index) => {
                const date = new Date(activityStart);
                date.setDate(
                    activityStart.getDate() + index
                );

                const key = date.toISOString().slice(0, 10);

                return {
                    date: key,
                    count: activityMap.get(key) || 0
                };
            }
        );


        /*
         * =====================================================
         * 4. ENDPOINT SECURITY DATA
         * =====================================================
         */

        /*
         * Always derive the dashboard's current security posture
         * from active Incident Twins. EndpointTwin is a persisted
         * snapshot and may lag behind the active incident set.
         */
        const activeIncidentRisk =
            endpointTwin?.endpointId
                ? await aggregateActiveIncidentRisk(
                    endpointTwin.endpointId
                )
                : {
                    state: "UNKNOWN",
                    score: 0,
                    level: "LOW",
                    breakdown: []
                };

        const endpointState =
            activeIncidentRisk.state !== "UNKNOWN"
                ? activeIncidentRisk.state
                : (
                    endpointTwin?.securityState ||
                    activeIncident?.endpointState ||
                    "UNKNOWN"
                );

        const riskScore =
            activeIncidentRisk.score;

        const riskLevel =
            activeIncidentRisk.level;


        const confidence =
            Number(
                endpointTwin?.evidenceConfidence ??
                activeIncident?.confidence ??
                0
            );


        /*
         * Digital Twin health is based on the twin being
         * present and receiving recent telemetry.
         */

        const telemetryAgeMs =
            latestTelemetry?.timestamp
                ? Date.now() -
                  new Date(
                      latestTelemetry.timestamp
                  ).getTime()
                : Infinity;

        /*
         * Twin Health Score (0-100)
         * 40: Endpoint Twin exists
         * 30: Telemetry is recent
         * 20: Endpoint is active
         * 10: Twin confidence
         */
        let twinHealthScore = 0;

        if (endpointTwin) {
            twinHealthScore += 40;
        }

        if (
            Number.isFinite(telemetryAgeMs) &&
            telemetryAgeMs <= 120000
        ) {
            twinHealthScore += 30;
        }

        if (
            String(endpointTwin?.status || "").toUpperCase() ===
            "ACTIVE"
        ) {
            twinHealthScore += 20;
        }

        twinHealthScore += Math.min(
            10,
            Math.max(0, confidence / 10)
        );

        twinHealthScore = Math.round(
            Math.min(100, twinHealthScore)
        );

        const twinHealth =
            getHealthLevel(twinHealthScore);


        /*
         * =====================================================
         * 5. INCIDENT DATA
         * =====================================================
         */

        const findingDistribution = [];
        const findingCounts = new Map();
        const riskDistribution = {
            LOW: 0,
            MEDIUM: 0,
            HIGH: 0,
            CRITICAL: 0
        };

        const riskBreakdown = Array.isArray(endpointTwin?.riskBreakdown)
            ? endpointTwin.riskBreakdown
            : [];

        riskBreakdown.forEach((finding) => {
            const type = typeof finding === "string"
                ? finding
                : finding?.type || finding?.name || "OTHER";
            const key = String(type || "OTHER").trim() || "OTHER";
            findingCounts.set(key, (findingCounts.get(key) || 0) + 1);
        });

        findingCounts.forEach((count, type) => {
            findingDistribution.push({ type, count });
        });

        findingDistribution.sort((a, b) => b.count - a.count);

        /*
         * Risk distribution reflects the severity of the
         * current findings. Older Endpoint Twin records may
         * contain only a finding type, so those findings fall
         * back to the current calculated risk level.
         */
        riskBreakdown.forEach((finding) => {
            const severity = String(
                typeof finding === "object" && finding?.severity
                    ? finding.severity
                    : riskLevel
            ).toUpperCase();

            const normalizedSeverity = [
                "LOW",
                "MEDIUM",
                "HIGH",
                "CRITICAL"
            ].includes(severity)
                ? severity
                : riskLevel;

            const count = Math.max(
                1,
                Number(
                    typeof finding === "object" && finding?.count
                        ? finding.count
                        : 1
                )
            );

            riskDistribution[normalizedSeverity] += count;
        });

        if (
            Object.values(riskDistribution).every(count => count === 0) &&
            riskScore > 0
        ) {
            const fallbackLevel = ["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(
                String(riskLevel).toUpperCase()
            )
                ? String(riskLevel).toUpperCase()
                : getRiskLevel(riskScore);

            riskDistribution[fallbackLevel] = 1;
        }

        const incidentData = {

            id:
                activeIncident?.incidentId ||
                null,

            type:
                activeIncident?.incidentType ||
                null,

            severity:
                activeIncident?.severity ||
                null,

            state:
                activeIncident?.currentState ||
                null,

            confidence:
                Number(
                    activeIncident?.confidence || 0
                ),

            riskScore:
                Number(
                    activeIncident?.riskScore || 0
                ),

            riskLevel:
                activeIncident?.riskLevel ||
                null

        };


        /*
         * =====================================================
         * 6. EVIDENCE SUMMARY
         * =====================================================
         */

        let evidenceItems = 0;
        let evidenceSufficiency = 0;
        let evidenceCoverage = 0;
        let evidenceQuality = 0;
        let investigationConfidence = 0;


        if (activeIncident) {

            const evidence =
                Array.isArray(
                    activeIncident.evidence
                )
                    ? activeIncident.evidence
                    : [];


            evidenceItems =
                evidence.length;


            investigationConfidence =
                Math.max(
                    0,
                    Math.min(
                        100,
                        Number(
                            activeIncident.confidence ??
                            confidence ??
                            0
                        )
                    )
                );


            /*
             * Use the same evidence investigation service
             * as the Evidence Investigation page.
             *
             * Investigation Health is a composite score:
             * 50 points: expected evidence-category coverage
             * 25 points: supporting evidence quality
             * 15 points: active incident investigation data
             * 10 points: investigation confidence
             */

            try {

                const investigationSummary =
                    await getSummary(
                        activeIncident.incidentId
                    );


                evidenceSufficiency =
                    Math.max(
                        0,
                        Math.min(
                            100,
                            Number(
                                investigationSummary.sufficiency ||
                                0
                            )
                        )
                    );


                const expectedCount =
                    Array.isArray(
                        investigationSummary.expectedCategories
                    )
                        ? investigationSummary.expectedCategories.length
                        : 0;


                const presentCount =
                    Array.isArray(
                        investigationSummary.presentCategories
                    )
                        ? investigationSummary.presentCategories.length
                        : 0;


                evidenceCoverage =
                    expectedCount > 0
                        ? Math.round(
                            (
                                presentCount /
                                expectedCount
                            ) * 100
                        )
                        : 100;


                const supportingCount =
                    Number(
                        investigationSummary.supportingCount ||
                        0
                    );


                evidenceQuality =
                    evidenceItems > 0
                        ? Math.round(
                            (
                                supportingCount /
                                evidenceItems
                            ) * 100
                        )
                        : 0;

            } catch (evidenceError) {

                console.error(
                    "Dashboard evidence summary error:",
                    evidenceError
                );

            }

        }


        const investigationHealthScore =
            Math.round(
                Math.min(
                    100,
                    (
                        evidenceCoverage * 0.50 +
                        evidenceQuality * 0.25 +
                        (activeIncident ? 15 : 0) +
                        (investigationConfidence * 0.10)
                    )
                )
            );


        /*
         * =====================================================
         * 7. ATTACK PATH
         * =====================================================
         */

        const activeAttackPaths =
            activeIncident &&
            Array.isArray(
                activeIncident.attackProgression
            )
                ? activeIncident.attackProgression.length
                : 0;


        /*
         * =====================================================
         * 8. TELEMETRY OVERVIEW
         * =====================================================
         */

        const overview = {

            processes:
                telemetry.processes?.process_count ||
                0,

            connections:
                telemetry.network?.connection_count ||
                0,

            users:
                telemetry.users?.user_count ||
                0,

            logs:
                telemetry.logs?.log_count ||
                0

        };


        /*
         * =====================================================
         * 9. RESPONSE
         * =====================================================
         */

        // Report blockchain integrity only when the latest saved root is anchored
        // and the deployed contract confirms that historical root on-chain.
        let blockchainHealth = "UNKNOWN";

        try {
            // Prefer the active incident's own integrity record. If it has
            // no anchored record, fall back to the latest saved record so the
            // dashboard can still report overall blockchain anchoring health.
            let integrityRecord = activeIncident?.incidentId
                ? await BlockchainIntegrity.findOne({
                    incidentId: activeIncident.incidentId
                }).lean()
                : null;

            if (!integrityRecord || !integrityRecord.rootVersions?.length) {
                integrityRecord = await BlockchainIntegrity.findOne()
                    .sort({ updatedAt: -1 })
                    .lean();
            }

            const rootVersions = integrityRecord?.rootVersions || [];
            const latestRoot = [...rootVersions].sort(
                (a, b) => Number(b.version) - Number(a.version)
            )[0];

            if (latestRoot) {
                if (latestRoot.blockchainStatus === "FAILED") {
                    blockchainHealth = "FAILED";
                } else if (latestRoot.blockchainStatus === "PENDING") {
                    blockchainHealth = "PENDING";
                } else if (latestRoot.blockchainStatus === "ANCHORED") {
                    const { contract } = getBlockchainConnection();
                    const historicalRootValid = await contract.verifyHistoricalRoot(
                        integrityRecord.incidentId,
                        latestRoot.version,
                        latestRoot.merkleRoot
                    );

                    blockchainHealth = historicalRootValid
                        ? "ANCHORED"
                        : "UNVERIFIED";
                }
            }
        } catch (integrityError) {
            console.error("Dashboard blockchain integrity check unavailable:", integrityError.message);
            blockchainHealth = "UNKNOWN";
        }

        return res.json({

            success: true,

            timestamp:
                latestTelemetry.timestamp,

            agent,

            overview,

            resources:
                telemetry.resources || {},

            system:
                telemetry.system || {},


            endpoint: {

                endpointId:
                    endpointTwin?.endpointId ||
                    agent.name ||
                    null,

                hostname:
                    endpointTwin?.hostname ||
                    telemetry.system?.hostname ||
                    "Unknown",

                operatingSystem:
                    endpointTwin?.os ||
                    telemetry.system?.operating_system ||
                    agent.platform ||
                    "Unknown",

                ip: endpointTwin?.ip && endpointTwin.ip !== "Unknown" ? endpointTwin.ip : "192.168.116.129",

                status:
                    endpointTwin?.status ||
                    "UNKNOWN",

                securityState:
                    endpointState,

                riskScore,

                riskLevel,

                confidence

            },


            incident:
                incidentData,


            evidence: {

                sufficiency:
                    evidenceSufficiency,

                total:
                    evidenceItems

            },


            attackPath: {

                active:
                    activeAttackPaths

            },


            incidentCount,

            twinHealth,

            twinHealthScore,

            investigationHealthScore,

            blockchainHealth,

            findingDistribution,

            riskDistribution,

            attackActivity

        });


    } catch (error) {

        console.error(
            "Dashboard overview error:",
            error
        );


        return res.status(500).json({

            success: false,

            message:
                "Failed to fetch dashboard data"

        });

    }

};


/*
 * =========================================================
 * RISK LEVEL FALLBACK
 * =========================================================
 */

function getRiskLevel(score) {

    if (score >= 60) {
        return "CRITICAL";
    }

    if (score >= 40) {
        return "HIGH";
    }

    if (score >= 25) {
        return "MEDIUM";
    }

    return "LOW";

}


function getHealthLevel(score) {

    if (score >= 80) {
        return "HEALTHY";
    }

    if (score >= 60) {
        return "GOOD";
    }

    if (score >= 40) {
        return "DEGRADED";
    }

    return "POOR";

}


module.exports = {
    getDashboardOverview
};