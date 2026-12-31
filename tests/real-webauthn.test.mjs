// Uses a synthetic P-256 authenticator and the REAL SimpleWebAuthn library.
// This proves the request/response cryptography works, but not a platform UI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { encodeCBOR } from "@levischuck/tiny-cbor";
import { generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
const b64 = x => Buffer.from(x).toString("base64url");
const sha = x => createHash("sha256").update(x).digest();

test("actual WebAuthn signature, challenge, origin and UV checks", async () => {
  const rpID = "localhost", origin = "http://localhost:8888";
  const {publicKey,privateKey} = generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const jwk = publicKey.export({format:"jwk"});
  const coseKey = encodeCBOR(new Map([[1,2],[3,-7],[-1,1],
    [-2,new Uint8Array(Buffer.from(jwk.x,"base64url"))],
    [-3,new Uint8Array(Buffer.from(jwk.y,"base64url"))]]));
  const credId = randomBytes(32), id=b64(credId);
  const rpHash=sha(rpID), zero=Buffer.alloc(4), len=Buffer.alloc(2);
  len.writeUInt16BE(credId.length);
  const uid = Buffer.from("mockUid","utf8");
  const reg=await generateRegistrationOptions({rpName:"Longcroft Rota",rpID,userID:uid,
    userName:"test",userDisplayName:"Test",attestationType:"none",timeout:60000,
    authenticatorSelection:{residentKey:"required",userVerification:"required"}});
  const attAuth=Buffer.concat([rpHash,Buffer.from([0x45]),zero,Buffer.alloc(16),len,credId,coseKey]);
  const attObj=encodeCBOR(new Map([["fmt","none"],["attStmt",new Map()],["authData",new Uint8Array(attAuth)]]));
  const registration={id,rawId:id,type:"public-key",clientExtensionResults:{},
    response:{clientDataJSON:b64(JSON.stringify({type:"webauthn.create",challenge:reg.challenge,origin,crossOrigin:false})),
      attestationObject:b64(attObj),transports:["internal"]}};
  const verified=await verifyRegistrationResponse({response:registration,expectedChallenge:reg.challenge,
    expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true});
  assert.equal(verified.verified,true);
  const k=verified.registrationInfo.credential;
  assert.equal(k.id,id);
  const stored={id:k.id,publicKey:b64(k.publicKey),counter:k.counter,transports:k.transports||[]};
  const opt=await generateAuthenticationOptions({rpID,allowCredentials:[],userVerification:"required",timeout:60000});
  function assertion(flags, clientOrigin=origin, privateSigningKey=privateKey){
    const counter=Buffer.alloc(4);counter.writeUInt32BE(1);
    const authData=Buffer.concat([rpHash,Buffer.from([flags]),counter]);
    const client=Buffer.from(JSON.stringify({type:"webauthn.get",challenge:opt.challenge,origin:clientOrigin,crossOrigin:false}));
    const sig=sign("sha256",Buffer.concat([authData,sha(client)]),privateSigningKey);
    return {id,rawId:id,type:"public-key",clientExtensionResults:{},response:{
      authenticatorData:b64(authData),clientDataJSON:b64(client),signature:b64(sig),userHandle:b64(uid)
    }};
  }
  const check=response=>verifyAuthenticationResponse({response,expectedChallenge:opt.challenge,
    expectedOrigin:origin,expectedRPID:rpID,credential:{id:stored.id,publicKey:new Uint8Array(Buffer.from(stored.publicKey,"base64url")),counter:stored.counter,transports:stored.transports},
    requireUserVerification:true});
  const success=await check(assertion(0x05));assert.equal(success.verified,true);assert.equal(success.authenticationInfo.newCounter,1);
  await assert.rejects(check(assertion(0x01))); // missing user verification
  await assert.rejects(check(assertion(0x05,"https://wrong.example"))); // wrong origin
  assert.equal((await check(assertion(0x05,origin,generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey))).verified,false); // invalid signature
});
