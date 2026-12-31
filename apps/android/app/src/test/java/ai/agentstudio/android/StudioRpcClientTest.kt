package ai.agentstudio.android

import ai.agentstudio.android.data.AgentListResponse
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.ScopedCookieJar
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Kernel acceptance E41 (I22): Origin-scoped CookieJar, token handshake & 401 single retry. */
class StudioRpcClientTest {
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun authenticatesWithTokenCookieAndUnwrapsRpcResult() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Set-Cookie", "dsh_session=ok_cookie; Path=/; HttpOnly")
                .setBody("ok"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"result":{"ok":true,"value":{"runs":[{"run_id":"r1","backend":"codex","state":"running"}]}}}"""),
        )

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Test", origin = origin, token = "tok_live")
        val client = StudioRpcClient()

        val res = client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
        assertEquals(1, res.runs.size)
        assertEquals("r1", res.runs.first().runId)

        val req1 = server.takeRequest()
        assertEquals("/?token=tok_live", req1.path)
        val req2 = server.takeRequest()
        assertEquals("/agent-studio-rpc/agent.list", req2.path)
        assertTrue(req2.getHeader("Cookie").orEmpty().contains("dsh_session=ok_cookie"))
    }

    @Test
    fun reauthenticatesOnceOnExpiredCookieAndMapsDomainErrors() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).addHeader("Set-Cookie", "dsh_session=s1; Path=/"))
        server.enqueue(MockResponse().setResponseCode(401).setBody("expired"))
        server.enqueue(MockResponse().setResponseCode(200).addHeader("Set-Cookie", "dsh_session=s2; Path=/"))
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"result":{"ok":false,"error":{"code":"agent-studio/owner-only-governance","message":"owner required"}}}"""),
        )

        val origin = server.url("/").toString().trimEnd('/')
        val profile = ConsoleProfile(name = "Test", origin = origin, token = "tok2")
        val client = StudioRpcClient()

        val err = runCatching {
            client.call(profile, "agent.list", deserializer = AgentListResponse.serializer())
        }.exceptionOrNull()

        assertTrue(err is StudioRpcException)
        val rpcErr = err as StudioRpcException
        assertEquals("owner-only-governance", rpcErr.code)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun scopedCookieJarIsolatesCookiesBySchemeHostAndPort() {
        val jar = ScopedCookieJar()
        val urlA = "http://10.147.18.30:3091/".toHttpUrl()
        val urlB = "http://10.147.18.30:3092/".toHttpUrl()
        val urlC = "https://10.147.18.30:3091/".toHttpUrl()
        val cookie = Cookie.parse(urlA, "dsh_session=isolated; Path=/; HttpOnly")!!
        jar.saveFromResponse(urlA, listOf(cookie))

        assertEquals(1, jar.loadForRequest(urlA).size)
        assertEquals(0, jar.loadForRequest(urlB).size)
        assertEquals(0, jar.loadForRequest(urlC).size)
    }
}
