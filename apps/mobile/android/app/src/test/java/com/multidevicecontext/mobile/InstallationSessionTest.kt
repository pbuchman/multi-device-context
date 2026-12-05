package com.multidevicecontext.mobile
import org.junit.Test
import org.junit.Assert.*
import org.json.JSONObject
class InstallationSessionTest {
 private val id="00000000-0000-4000-8000-000000000001"
 @Test fun persistsBeforeSessionAndNeverReturnsProof() {
  val stored=mutableMapOf<String,JSONObject>();var enrollments=0
  val session=InstallationSession({stored[it]},{key,value->stored[key]=value},{path,_,body->
   if(path.endsWith("enroll")) {enrollments++;JSONObject().put("device",JSONObject().put("id",id)).put("credential","a".repeat(43))}
   else {assertEquals(stored["account"]?.getString("credential"),body.getString("credential"));JSONObject().put("uid","owner").put("customToken","token").put("credential","must-not-leak").put("device",JSONObject().put("id",id))}
  },{"account"},"Phone")
  assertFalse(session.exchange("token").has("credential"));session.invalidate();session.exchange("token")
  assertEquals(1,enrollments)
 }
 @Test fun signOutDuringEnrollmentDoesNotPersist() {
  var saved=false;lateinit var session:InstallationSession
  session=InstallationSession({null},{_,_->saved=true},{_,_,_->session.invalidate();JSONObject().put("device",JSONObject().put("id",id)).put("credential","a".repeat(43))},{"account"},"Phone")
  assertThrows(IllegalStateException::class.java) {session.exchange("token")};assertFalse(saved)
 }
 @Test fun accountPartitionsCannotReuseProof() {
  val stored=mutableMapOf<String,JSONObject>();var enrollments=0
  val session=InstallationSession({stored[it]},{key,value->stored[key]=value},{path,_,_->
   if(path.endsWith("enroll")) {enrollments++;JSONObject().put("device",JSONObject().put("id",id)).put("credential","a".repeat(43))}
   else JSONObject().put("uid","owner").put("customToken","token").put("device",JSONObject().put("id",id))
  },{it},"Phone")
  session.exchange("one");session.exchange("two");assertEquals(2,enrollments)
 }
 @Test fun backgroundVoiceSessionRequiresStoredProofForExactOwnerAndDevice() {
  val owner=VoiceOwner("owner",id)
  val proof=JSONObject().put("deviceId",id).put("credential","a".repeat(43))
  val session=InstallationSession({ proof },{_,_->fail("background upload must never enroll or write")}, {_,_,_->error("unexpected ordinary exchange") },{"account"},"Phone")
  val result=session.exchangeForVoice("token",owner) { stored ->
   assertSame(proof,stored)
   JSONObject().put("uid",owner.uid).put("customToken","synthetic").put("device",JSONObject().put("id",owner.deviceId))
  }
  assertEquals(owner.uid,result.getString("uid"))
  assertThrows(VoiceLoginRequired::class.java) {
   session.exchangeForVoice("token",owner.copy(deviceId=java.util.UUID.randomUUID().toString())) { error("unexpected session request") }
  }
  assertThrows(VoiceLoginRequired::class.java) {
   session.exchangeForVoice("token",owner) {
    JSONObject().put("uid","different").put("customToken","synthetic").put("device",JSONObject().put("id",owner.deviceId))
   }
  }
  assertThrows(VoiceUploadCancelled::class.java) {
   session.exchangeForVoice("token",owner) {
    session.invalidate()
    result
   }
  }
 }

}
