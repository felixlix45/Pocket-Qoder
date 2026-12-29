package com.pocketqoder.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingParserTest {

    private fun assertInvalidQr(payload: String) {
        assertThrows(IllegalArgumentException::class.java) { PairingParser.parse(payload) }
    }

    private fun assertInvalidUrl(url: String, token: String = "tok123") {
        assertThrows(IllegalArgumentException::class.java) { PairingParser.validate(url, token) }
    }

    @Test
    fun `parses bridge style unencoded pairing uri`() {
        val cfg = PairingParser.parse("pocketqoder://pair?url=ws://192.168.1.20:8787&token=deadbeef01234567")
        assertEquals("ws://192.168.1.20:8787", cfg.url)
        assertEquals("deadbeef01234567", cfg.token)
    }

    @Test
    fun `parses percent encoded nested url and decodes exactly once`() {
        val cfg = PairingParser.parse(
            "pocketqoder://pair?url=ws%3A%2F%2F192.168.1.20%3A8787%2Fbridge&token=tok%2B123",
        )
        assertEquals("ws://192.168.1.20:8787/bridge", cfg.url)
        assertEquals("tok+123", cfg.token)
    }

    @Test
    fun `plus sign in token is not converted to space`() {
        val cfg = PairingParser.parse("pocketqoder://pair?url=ws://host.local:8787&token=ab+cd")
        assertEquals("ab+cd", cfg.token)
    }

    @Test
    fun `double encoded url fails scheme validation instead of decoding twice`() {
        assertInvalidQr("pocketqoder://pair?url=ws%253A%252F%252F192.168.1.20%253A8787&token=abc")
    }

    @Test
    fun `supports wss ipv6 and explicit ports`() {
        assertEquals("wss://bridge.example.com", PairingParser.validate("wss://bridge.example.com", "t").url)
        assertEquals("ws://[2001:db8::1]:8787", PairingParser.validate("ws://[2001:db8::1]:8787", "t").url)
        val encodedV6 = PairingParser.parse("pocketqoder://pair?url=ws%3A%2F%2F%5B%3A%3A1%5D%3A8787&token=t")
        assertEquals("ws://[::1]:8787", encodedV6.url)
    }

    @Test
    fun `rejects duplicate parameters and embedded token injection`() {
        assertInvalidQr("pocketqoder://pair?url=ws://h:8787&token=a&token=b")
        assertInvalidQr("pocketqoder://pair?url=ws://h:8787&url=ws://h2:8787&token=a")
        assertInvalidQr("pocketqoder://pair?url=ws://h:8787%3Ftoken%3Devil&token=real")
        assertInvalidUrl("ws://h:8787?token=evil")
        assertInvalidUrl("ws://h:8787?TOKEN=evil")
        assertInvalidUrl("ws://h:8787?x=1&token=evil")
        assertInvalidUrl("ws://h:8787?x=1&x=2")
    }

    @Test
    fun `rejects userinfo fragments wrong schemes and missing hosts`() {
        assertInvalidUrl("ws://user:pw@192.168.1.5:8787")
        assertInvalidUrl("ws://user@192.168.1.5:8787")
        assertInvalidUrl("ws://192.168.1.5:8787#frag")
        assertInvalidUrl("ws://192.168.1.5:8787#")
        assertInvalidUrl("http://192.168.1.5:8787")
        assertInvalidUrl("https://192.168.1.5:8787")
        assertInvalidUrl("tcp://192.168.1.5:8787")
        assertInvalidUrl("ws:///pathonly")
        assertInvalidUrl("ws://")
        assertInvalidUrl("")
        assertInvalidUrl("   ")
        assertInvalidUrl("not a uri")
    }

    @Test
    fun `rejects invalid ports and control characters`() {
        assertInvalidUrl("ws://host:0")
        assertInvalidUrl("ws://host:65536")
        assertInvalidUrl("ws://host:70000")
        assertInvalidUrl("ws://host:-1")
        assertInvalidUrl("ws://host:abc")
        assertInvalidUrl("ws://host:8787/\npath")
        assertInvalidUrl("ws://host:8787/pa\tth")
        assertInvalidUrl("ws://host:")
    }

    @Test
    fun `rejects blank or whitespace tokens`() {
        assertInvalidUrl("ws://host:8787", "")
        assertInvalidUrl("ws://host:8787", "   ")
        assertInvalidUrl("ws://host:8787", "ab cd")
        assertInvalidUrl("ws://host:8787", "abc\nxyz")
        assertInvalidUrl("ws://host:8787", "abc\txyz")
    }

    @Test
    fun `rejects non pairing QR schemes hosts fragments and malformed encoding`() {
        assertInvalidQr("")
        assertInvalidQr("https://example.com?url=ws://h:8787&token=a")
        assertInvalidQr("pocketqoder://other?url=ws://h:8787&token=a")
        assertInvalidQr("pocketqoder://user@pair?url=ws://h:8787&token=a")
        assertInvalidQr("pocketqoder://pair?url=ws://h:8787")
        assertInvalidQr("pocketqoder://pair?token=a")
        assertInvalidQr("pocketqoder://pair?url=ws://h:8787&token=a#frag")
        assertInvalidQr("pocketqoder://pair?url=ws%ZZ:8787&token=a")
        assertInvalidQr("pocketqoder://pair?url=ws%3A%2F%2Fh%0D%0Aevil&token=a")
    }

    @Test
    fun `error messages never echo token value`() {
        val secret = "superSecretTokenValue999"
        val ex = assertThrows(IllegalArgumentException::class.java) {
            PairingParser.parse("pocketqoder://user@pair?url=ws://h:8787&token=$secret")
        }
        assertFalse(ex.message.orEmpty().contains(secret))

        val ex2 = assertThrows(IllegalArgumentException::class.java) {
            PairingParser.validate("ws://u:$secret@h:8787", secret)
        }
        assertFalse(ex2.message.orEmpty().contains(secret))
        assertTrue(ex2.message!!.isNotBlank())
    }

    @Test
    fun `validate trims surrounding whitespace`() {
        val cfg = PairingParser.validate("  ws://192.168.1.5:8787  ", "  mytoken  ")
        assertEquals(PairingConfig("ws://192.168.1.5:8787", "mytoken"), cfg)
    }
}
