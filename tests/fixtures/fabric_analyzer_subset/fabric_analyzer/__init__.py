"""Test-only subset of fabric-model-analyzer's `fabric_analyzer` package (tmdl, pbir, dependency).

The Fabric BI adapter parses semantic models through the *target repo's* `fabric_analyzer`
package. This copy lets the moved adapter tests run inside Turbo without that repo. It is a
fixture: do not edit it to change adapter behaviour, and the real package's `.env` loading is
deliberately omitted.
"""
