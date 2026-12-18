# Hardware

The same specs apply to the Docker image and the native packages.

## Minimum

- 64-bit CPU, arm64 or x64.
- 2 GB RAM.
- 16 GB industrial-grade eMMC or SSD. No SD card.
- glibc 2.34 or newer: Debian 12, Ubuntu 22.04, RHEL 9 or newer.
- Ethernet.

## Reference

- 4 cores, 4 GB RAM, 32 GB eMMC.
- Two Ethernet ports: the site LAN for the stations and the admin page, the uplink to the CSMS.
- DIN rail mount, -20 to 60 C operating range, 24 V DC input.
- LTE built in or through a router.
- Examples: Revolution Pi Connect 5 ([DigiKey product highlight](https://www.digikey.com/en/product-highlight/k/kunbus/revpi-connect-5)) and Moxa UC-3400A ([datasheet v1.3](https://www.moxa.com/getmedia/8dd92a8f-a20f-489c-9066-28fd3c8116d4/moxa-uc-3400a-series-datasheet-v1.3.pdf)).

## Platform priority

Builds, tests and support follow this order: Linux arm64, Linux x64, Windows x64, Windows on ARM. 32-bit armv7 gateways are not supported.

A TPM 2.0 or secure element helps when the gateway has one.
