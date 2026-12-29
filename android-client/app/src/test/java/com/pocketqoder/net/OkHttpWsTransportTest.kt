package com.pocketqoder.net

import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OkHttpWsTransportTest {

    private fun readHttpHeaderBlock(input: InputStream): String {
        val out = StringBuilder()
        var matched = 0
        val end = charArrayOf('\r', '\n', '\r', '\n')
        while (matched < 4) {
            val b = input.read()
            if (b < 0) throw IllegalStateException("EOF during HTTP headers")
            out.append(b.toChar())
            matched = if (b.toChar() == end[matched]) matched + 1 else if (b.toChar() == '\r') 1 else 0
        }
        return out.toString()
    }

    private fun readFully(input: InputStream, n: Int): ByteArray {
        val buf = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(buf, off, n - off)
            if (r < 0) throw IllegalStateException("EOF reading frame")
            off += r
        }
        return buf
    }

    @Test
    fun `ws url connects over real socket sends auth and exchanges text frames`() {
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).apply {
            soTimeout = 5_000
        }
        val port = serverSocket.localPort
        val headersRef = AtomicReference<String>()
        val clientFrameText = AtomicReference<String>()
        val serverFrameRead = CountDownLatch(1)
        val serverFailure = AtomicReference<Throwable>()

        val serverThread = thread(start = true, isDaemon = true, name = "test-ws-server") {
            try {
                serverSocket.accept().use { socket ->
                    socket.soTimeout = 5_000
                    val input = socket.getInputStream()
                    val output = socket.getOutputStream()
                    val rawHeaders = readHttpHeaderBlock(input)
                    headersRef.set(rawHeaders)

                    val keyLine = rawHeaders.lineSequence()
                        .first { it.startsWith("Sec-WebSocket-Key:", ignoreCase = true) }
                    val key = keyLine.substringAfter(':').trim()
                    val accept = Base64.getEncoder().encodeToString(
                        MessageDigest.getInstance("SHA-1")
                            .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.US_ASCII)),
                    )
                    output.write(
                        ("HTTP/1.1 101 Switching Protocols\r\n" +
                            "Upgrade: websocket\r\n" +
                            "Connection: Upgrade\r\n" +
                            "Sec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.US_ASCII),
                    )
                    output.flush()

                    val hello = "hello-bridge".toByteArray(Charsets.UTF_8)
                    output.write(byteArrayOf(0x81.toByte(), hello.size.toByte()))
                    output.write(hello)
                    output.flush()

                    val b0 = input.read()
                    val b1 = input.read()
                    assertTrue((b0 and 0x0F) == 1)
                    assertTrue((b1 and 0x80) != 0)
                    val len = b1 and 0x7F
                    assertTrue(len < 126)
                    val mask = readFully(input, 4)
                    val masked = readFully(input, len)
                    val plain = ByteArray(len) { i -> (masked[i].toInt() xor mask[i % 4].toInt()).toByte() }
                    clientFrameText.set(String(plain, Charsets.UTF_8))
                    serverFrameRead.countDown()
                }
            } catch (t: Throwable) {
                serverFailure.set(t)
                serverFrameRead.countDown()
            }
        }

        val client = OkHttpClient.Builder()
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
        val openLatch = CountDownLatch(1)
        val msgLatch = CountDownLatch(1)
        val failRef = AtomicReference<Throwable>()
        val received = AtomicReference<String>()

        val transport = OkHttpWsTransport(client)
        val connection = transport.connect(
            WsRequest("ws://127.0.0.1:$port/bridge", "tokSecret123"),
            object : WsListener {
                override fun onOpen(connection: WsConnection) {
                    openLatch.countDown()
                }

                override fun onMessage(connection: WsConnection, text: String) {
                    received.set(text)
                    msgLatch.countDown()
                }

                override fun onClosed(connection: WsConnection, code: Int, reason: String) = Unit

                override fun onFailure(connection: WsConnection, error: Throwable) {
                    failRef.set(error)
                    openLatch.countDown()
                }
            },
        )

        try {
            assertTrue("Expected WS onOpen", openLatch.await(5, TimeUnit.SECONDS))
            assertNull(failRef.get())
            assertTrue("Expected inbound text frame", msgLatch.await(5, TimeUnit.SECONDS))
            assertEquals("hello-bridge", received.get())

            assertTrue(connection.send("ping-ok"))
            assertTrue("Expected client frame at server", serverFrameRead.await(5, TimeUnit.SECONDS))
            serverThread.join(5000)
            assertNull(serverFailure.get())
            assertEquals("ping-ok", clientFrameText.get())

            val raw = headersRef.get()
            val requestLine = raw.lineSequence().first()
            assertEquals("GET /bridge?token=tokSecret123 HTTP/1.1", requestLine)
            assertTrue(raw.contains("Authorization: Bearer tokSecret123", ignoreCase = true))
        } finally {
            connection.cancel()
            serverSocket.close()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }

    @Test
    fun `wss url is accepted without synchronous scheme error`() {
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val client = OkHttpClient.Builder()
            .connectTimeout(1, TimeUnit.SECONDS)
            .readTimeout(1, TimeUnit.SECONDS)
            .build()
        val transport = OkHttpWsTransport(client)
        try {
            val connection = transport.connect(
                WsRequest("wss://127.0.0.1:${serverSocket.localPort}/ws", "tokSecret123"),
                object : WsListener {
                    override fun onOpen(connection: WsConnection) = Unit
                    override fun onMessage(connection: WsConnection, text: String) = Unit
                    override fun onClosed(connection: WsConnection, code: Int, reason: String) = Unit
                    override fun onFailure(connection: WsConnection, error: Throwable) = Unit
                },
            )
            assertNotNull(connection)
            connection.cancel()
        } finally {
            serverSocket.close()
            client.dispatcher.executorService.shutdownNow()
            client.connectionPool.evictAll()
        }
    }
}
