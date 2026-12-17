const { isIP } = require("node:net");
const Telemetry = require("../models/Telemetry");
const EndpointTwin = require("../models/EndpointTwin");
const SecurityStateHistory = require("../models/securityStateHistory");

const {
    evaluateSecurityState
} = require("../services/securityStateEngine");

const {
    correlateIncident
} = require("../services/incidentCorrelationService");

const {
    createDetectionAlerts
} = require("../services/alertService");


const receiveTelemetry = async (req, res) => {

    try {

        const telemetryData = req.body;


        // =====================================================
        // 1. ANALYZE TELEMETRY
        // =====================================================

        const securityAnalysis =
            evaluateSecurityState(
                telemetryData.telemetry || {}
            );


        // =====================================================
        // 2. STORE RAW TELEMETRY
        // =====================================================

            const savedTelemetry =
                await Telemetry.create(
                    telemetryData
                );

        // =====================================================
        // 3. EXTRACT TELEMETRY
        // =====================================================

        const data =
            telemetryData.telemetry || {};

        const system =
            data.system || {};

        const processes =
            data.processes || {};

        const network =
            data.network || {};

        const users =
            data.users || {};

        const logs =
            data.logs || {};


        // =====================================================
        // 4. ENDPOINT INFORMATION
        // =====================================================

        const agent =
            telemetryData.agent || {};

        const endpointId =
            agent.name ||
            telemetryData.hostname ||
            "CYBERTWIN-ENDPOINT";

        const hostname =
            system.hostname ||
            telemetryData.hostname ||
            "Unknown";

        const os =
            agent.platform ||
            system.os ||
            "Linux";

        // Only use addresses reported as local to the monitored endpoint.
        const connections = [network.connections, network.connections_list,
            network.connection_list, network.connections_detail]
            .filter(Array.isArray).flat();
        const candidates = [
            network.ip, network.local_ip, network.primary_ip,
            network.ip_address, system.ip, system.ip_address, agent.ip,
            ...connections.map(c => c?.local_address?.ip || c?.local_ip)
        ].filter(value => typeof value === "string")
            .map(value => value.trim())
            .filter(value => isIP(value) && !/^127\./.test(value)
                && !["0.0.0.0", "::", "::1"].includes(value)
                && !/^::ffff:127\./i.test(value));
        const ip = candidates.find(value => isIP(value) === 4)
            || candidates[0] || "Unknown";


        // =====================================================
        // 5. GET PREVIOUS ENDPOINT TWIN
        // =====================================================

        const previousEndpoint =
            await EndpointTwin.findOne({
                endpointId
            });


        // =====================================================
        // 6. UPDATE ENDPOINT TWIN
        // =====================================================

        const endpointTwin =
            await EndpointTwin.findOneAndUpdate(

                { endpointId },

                {
                    endpointId,

                    hostname,

                    os,

                    ip,

                    status: "ACTIVE",

                    securityState:
                        securityAnalysis.state,

                    riskScore:
                        securityAnalysis.score,

                    evidenceConfidence:
                        securityAnalysis.confidence,

                    /*
                     * Use the risk level calculated
                     * by the Risk Score Engine.
                     */
                    riskLevel:
                        securityAnalysis.riskLevel,

                    riskBreakdown:
                        buildRiskBreakdown(
                            securityAnalysis.findings
                        ),

                    telemetry: {

                        processes:
                            processes.process_count ||
                            processes.count ||
                            0,

                        connections:
                            network.connection_count ||
                            network.connections ||
                            0,

                        users:
                            users.user_count ||
                            users.count ||
                            0,

                        logs:
                            logs.log_count ||
                            logs.count ||
                            0
                    },

                    lastUpdated:
                        new Date()
                },

                {
                    returnDocument: "after",
                    upsert: true
                }
            );


        // =====================================================
        // 7. INCIDENT CORRELATION
        // =====================================================

        const incidentCorrelation =
            await correlateIncident({

                endpointId,

                hostname,

                telemetryId: savedTelemetry._id,

                securityAnalysis

            });


        // =====================================================
        // 10. REBUILD ENDPOINT RISK FROM ACTIVE INCIDENTS
        // =====================================================

        /*
         * Endpoint Twin risk represents the attacks that are still
         * active on the endpoint, not only the findings present in
         * the latest telemetry packet.
         *
         * This is important because authentication/file events are
         * intentionally deduplicated by the agent. Once an attack
         * stops producing new events, its finding disappears from
         * the next telemetry packet, but the corresponding Incident
         * Twin remains active.
         *
         * Therefore the Endpoint Twin must aggregate active
         * Incident Twins before deciding its current state.
         */
        const {
            aggregateActiveIncidentRisk
        } = require("../services/incidentRiskService");

        const activeIncidentRisk =
            await aggregateActiveIncidentRisk(endpointId);

        await EndpointTwin.findOneAndUpdate(
            { endpointId },
            {
                securityState:
                    activeIncidentRisk.state,

                riskScore:
                    activeIncidentRisk.score,

                riskLevel:
                    activeIncidentRisk.level,

                riskBreakdown:
                    activeIncidentRisk.breakdown,

                lastUpdated:
                    new Date()
            }
        );

        // =====================================================
        // 11. SAVE AGGREGATED SECURITY STATE HISTORY
        // =====================================================

        const stateChanged =
            !previousEndpoint ||
            previousEndpoint.securityState !==
                activeIncidentRisk.state;

        const riskChanged =
            !previousEndpoint ||
            previousEndpoint.riskScore !==
                activeIncidentRisk.score;

        if (stateChanged || riskChanged) {

            await SecurityStateHistory.create({

                endpointId,

                state:
                    activeIncidentRisk.state,

                riskScore:
                    activeIncidentRisk.score,

                riskLevel:
                    activeIncidentRisk.level,

                confidence:
                    securityAnalysis.confidence,

                findings:
                    securityAnalysis.findings,

                changedAt:
                    new Date()
            });
        }


        // =====================================================
        // 11. LIVE ATTACK ALERTS
        // =====================================================

        const liveAlerts =
            await createDetectionAlerts({

                endpointId,

                hostname,

                incidentId:
                    incidentCorrelation.incident?.incidentId ||
                    null,

                findings:
                    securityAnalysis.findings

            });


        // =====================================================
        // 12. RESPONSE

        res.status(201).json({

            success: true,

            message:
                "Telemetry received successfully",

            telemetryId:
                savedTelemetry._id,

            securityAnalysis,


            // =================================================
            // ENDPOINT TWIN
            // =================================================

            endpointTwin: {

                endpointId:
                    endpointTwin.endpointId,

                status:
                    endpointTwin.status,

                securityState:
                    activeIncidentRisk.state,

                riskScore:
                    activeIncidentRisk.score,

                riskLevel:
                    activeIncidentRisk.level,

                evidenceConfidence:
                    securityAnalysis.confidence,

                riskBreakdown:
                    activeIncidentRisk.breakdown,

                lastUpdated:
                    new Date()
            },


            // =================================================
            // INCIDENT TWIN
            // =================================================

            incidentTwin:
                incidentCorrelation.incident,

            liveAlerts

        });


    } catch (error) {

        console.error(
            "Telemetry ingestion error:",
            error
        );

        res.status(500).json({

            success: false,

            message:
                "Failed to store telemetry",

            error:
                error.message
        });

    }
};


// =========================================================
// RISK BREAKDOWN
// =========================================================

function buildRiskBreakdown(findings) {

    if (!Array.isArray(findings)) {

        return [];

    }

    return findings.map(

        finding => ({

            type:
                finding.type,

            severity:
                finding.severity,

            score:
                getFindingScore(
                    finding.severity
                ),

            count:
                finding.count || 0,

            description:
                finding.description || ""

        })

    );
}


// =========================================================
// FINDING SCORE
// =========================================================

function getFindingScore(severity) {

    if (severity === "CRITICAL") {

        return 40;

    }

    if (severity === "HIGH") {

        return 30;

    }

    if (severity === "MEDIUM") {

        return 15;

    }

    if (severity === "LOW") {

        return 5;

    }

    return 0;
}


// =========================================================
// EXPORT
// =========================================================

module.exports = {

    receiveTelemetry

};