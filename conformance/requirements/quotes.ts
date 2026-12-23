// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Verbatim quotes of the OCA Application Note "Local Controllers in OCPP 2.x" v1.0 that the
 * Not applicable results cite (NA cases quote the note). Page numbers are the
 * printed footer numbers.
 */
export const QUOTES = {
  section2Channel:
    'There may be situations where a Local Controller does not have its own websocket connection to CSMS, and configuration of the Local Controller is done via a different, proprietary channel. (section 2, p. 3)',
  lc010:
    'LC IS RECOMMENDED to create a websocket connection to CSMS with its own identity that CSMS can use to configure and control the LC. (LC.010, p. 20)',
  lc011Condition: 'LC.011 condition: "LC.010 AND ..." (p. 21): the rows that build on LC.010.',
  lc019:
    'When LC sends a SignCertificateRequest for an LCCertificate: The DNS name in the CSR SHALL be unique to this LC and match the address in OcppLcUrl. (LC.019, p. 21)',
  lc01fr010:
    'When LC supports local load-balancing AND LC receives a GetBaseReportRequest on its own websocket connection to CSMS: LC SHALL report SmartChargingCtrlr.Enabled as true and LocalController.Functions SHALL contain "LocalLoadBalancing". (LC01.FR.010, p. 27)',
  lc02fr010:
    'When LC receives a GetBaseReportRequest on its own websocket connection to CSMS AND LC supports an authorization cache: LC SHALL report AuthCacheCtrlr.Available as true. (LC02.FR.010, p. 28)',
  lc02fr100:
    'When LC receives a GetBaseReportRequest on its own websocket connection to CSMS AND LC supports a local authorization list: LC SHALL report LocalAuthListCtrlr.Available as true. (LC02.FR.100, p. 28)',
  lc02fr120:
    'When LC receives an AuthorizeRequest from CS AND LC has a Local Authorization List: LC SHALL respond with an AuthorizeResponse with idTokenInfo based on local Authorization List as described in use cases C13, C14. (LC02.FR.120, p. 28)',
  lc01fr020:
    'When EMS sets a ChargingStationExternalConstraints on LC OR: When CSMS sets a ChargingStationMaxProfile on LC OR: When LC is configured with a maximum capacity: LC allocates this capacity among CSs as Tx(Default)Profiles. (LC01.FR.020, p. 27)',
  lc014:
    'If LC does not report a value for the variable LocalController.Functions CSMS SHOULD assume that LC is working in "Proxy" mode. (LC.014, p. 21)',
  lc067:
    'Following LC.066: CS will respond with TriggerMessageResponse(Accepted) AND will send a BootNotificationRequest. (LC.067, p. 23)',
  lc080:
    'When CS connects to LC with security profile 2 AND Locally cached credentials for CS are present AND CS has rebooted prior to connecting: CS will send a BootNotificationRequest. (LC.080, p. 23)',
  lc083:
    'LC.082: CSMS SHALL check that the identity for which LC opens a connection to CS, is indeed from a CS that is known to be part of the LC cluster. (LC.083, p. 23)',
  lc084:
    'LC.081 AND CS has rebooted prior to connecting: CS will send a BootNotificationRequest. (LC.084, p. 23)',
  lc140:
    'When LC is running low on memory: The LC MAY drop TransactionEventRequest (eventType = Updated) messages that do not have triggerReason LimitSet, CostLimitReached, EnergyLimitReached, TimeLimitReached or SoCLimitReached in the same way as described for charging stations in E12.FR.04 and J02.FR.12. (LC.140, p. 25)',
  lc015:
    'LC.010 AND If LC receives a BootNotificationResponse with status = Rejected on its own connection to CSMS: LC SHALL disconnect all websocket connections to CSMS and not open any new websockets to CSMS until a BootNotificationResponse has been received that is not Rejected. (LC.015, p. 21)',
  lc016:
    'LC.010 AND If LC receives a BootNotificationResponse with status = Pending on its own connection to CSMS: This SHALL NOT affect connections from CSs to LC or from LC to CSMS other than LC\u2019s own connection to CSMS. (LC.016, p. 21)',
  scope: 'Relevant for OCPP version: 2.0.1 and 2.1. (p. 1)',
} as const;
