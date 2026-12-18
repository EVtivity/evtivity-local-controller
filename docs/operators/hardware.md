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
- DIN rail mount, -20 to 60 C operating range or wider, 24 V DC input.
- LTE built in or through a router.
- Examples: Revolution Pi Connect 5 ([DigiKey product highlight](https://www.digikey.com/en/product-highlight/k/kunbus/revpi-connect-5)) and Moxa UC-3400A ([datasheet v1.3](https://www.moxa.com/getmedia/8dd92a8f-a20f-489c-9066-28fd3c8116d4/moxa-uc-3400a-series-datasheet-v1.3.pdf)).

## Environment

- **Placement**: indoors in the electrical room or the charger cabinet. Outdoors only inside an enclosure rated IP54 or higher, or NEMA 3R or 4X, out of direct sun where possible. NEMA Type 3R protects against rain, sleet and snow; Type 4X adds windblown dust, hose-directed water and corrosion ([NEMA enclosure types](https://nema.org/docs/default-source/products-document-library/nema-enclosure-types.pdf)). IP ratings do not cover corrosion, and IP66 corresponds roughly to NEMA 4 or 4X ([NEMA enclosure FAQ](https://www.nema.org/Standards/About-Standards/Documents/FAQ-Enclosures.pdf)). A NEMA 4X / IP66 wall box beside the switchboard is a typical choice. The gateways themselves are IP20 (Revolution Pi Connect 5) and IP30 (Moxa UC-3400A), so they need that enclosure outdoors.
- **Operating temperature**: a gateway rated for the site's climate. The Revolution Pi Connect 5 runs from -25 to 60 C ([datasheet](https://revolutionpi.com/shop/en/mwdownloads/download/link/id/81)); for very cold or hot sites, an extended-range unit such as the Moxa UC-3400A runs from -40 to 70 C ([datasheet v1.3](https://www.moxa.com/getmedia/8dd92a8f-a20f-489c-9066-28fd3c8116d4/moxa-uc-3400a-series-datasheet-v1.3.pdf)). The temperature inside the enclosure counts, not the outside air: the internal heat load and the sun raise it. A sizing method divides the heat load by the enclosure surface area and reads the rise from a chart, for example about 17 C (30 F) for 300 W in 42 ft2 ([Elliott Electric heat dissipation guide](https://elliottelectric.com/StaticPages/ElectricalReferences/Guides/Heat_Dissipation_Electrical_Enclosures.aspx)); a light surface color and a sun shield lower the solar gain ([solar shielding paper](https://media.onlinecomponents.com/productfiles/others/wp_solarshielding.pdf)).
- **Humidity**: non-condensing inside the enclosure; the Moxa UC-3400A is rated 5 to 95 % RH non-condensing. Against condensation, use an enclosure heater controlled by a hygrostat ([Rittal](https://rittal.com/pdf-creator/variant/us-en/3118000)) and a drain vent that equalizes pressure ([nVent Hoffman drain vent](https://origin-nvent.nvent.com/hoffman/products/non-metallic-drain-vent)).
- **Power**: a stable 24 V DC supply (the reference gateways) or mains through the gateway's own supply. Add surge protection on the supply: 24 V AC/DC surge protective devices exist to IEC 61643-11 and for signal lines to IEC 61643-21 ([Phoenix Contact surge protection](https://www.phoenixcontact.com/en-ie/products/surge-protection)).
- **Cellular**: mount the LTE antenna outside a metal enclosure. A measurement found about 25 dB loss at 850 MHz inside a metal enclosure, and metal near the antenna detunes it ([Power Monitors white paper](https://powermonitors.com/whitepapers/blog-cell-signal-strength-inside-metal-enclosures/)); router makers advise an external antenna for metal cabinets ([Teltonika](https://www.teltonika-networks.com/blog/router-antennas-how-to-optimise-your-connectivity)).

## Platform priority

Builds, tests and support follow this order: Linux arm64, Linux x64, Windows x64, Windows on ARM. 32-bit armv7 gateways are not supported.

A TPM 2.0 or secure element helps when the gateway has one.
