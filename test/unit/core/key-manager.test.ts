// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {before, describe, it} from 'mocha';

import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import sinon from 'sinon';
import * as x509 from '@peculiar/x509';
import {KeyManager} from '../../../src/core/key-manager.js';
import * as constants from '../../../src/core/constants.js';
import {type NodeAlias} from '../../../src/types/aliases.js';
import {Duration} from '../../../src/core/time/duration.js';
import {container} from 'tsyringe-neo';
import {InjectTokens} from '../../../src/core/dependency-injection/inject-tokens.js';
import {PathEx} from '../../../src/business/utils/path-ex.js';
import {type NodeKeyObject} from '../../../src/types/node-key-object.js';
import {type PrivateKeyAndCertificateObject} from '../../../src/types/private-key-and-certificate-object.js';
import {type K8Factory} from '../../../src/integration/kube/k8-factory.js';
import {NamespaceName} from '../../../src/types/namespace/namespace-name.js';
import {NodeKeyLoadFailedSoloError} from '../../../src/core/errors/classes/component/node-key-load-failed-solo-error.js';

describe('KeyManager', (): void => {
  const keyManager: KeyManager = container.resolve(InjectTokens.KeyManager);

  it('should generate signing key', async (): Promise<void> => {
    const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
    const nodeAlias: NodeAlias = 'node1' as NodeAlias;
    const keyPrefix: string = constants.SIGNING_KEY_PREFIX;

    const signingKey: NodeKeyObject = await keyManager.generateSigningKey(nodeAlias);

    const nodeKeyFiles: PrivateKeyAndCertificateObject = keyManager.prepareNodeKeyFilePaths(
      nodeAlias,
      temporaryDirectory,
    );
    const files: PrivateKeyAndCertificateObject = await keyManager.storeNodeKey(
      nodeAlias,
      signingKey,
      temporaryDirectory,
      nodeKeyFiles,
      keyPrefix,
    );
    expect(files.privateKeyFile).not.to.be.null;
    expect(files.certificateFile).not.to.be.null;

    const nodeKey: NodeKeyObject = await keyManager.loadSigningKey(nodeAlias, temporaryDirectory);
    expect(nodeKey.certificate.rawData.toString()).to.equal(signingKey.certificate.rawData.toString());
    expect(nodeKey.privateKey.algorithm).to.deep.equal(signingKey.privateKey.algorithm);
    expect(nodeKey.privateKey.type).to.deep.equal(signingKey.privateKey.type);

    expect(
      await signingKey.certificate.verify({
        publicKey: signingKey.certificate.publicKey,
        signatureOnly: true,
      }),
    ).to.be.true;

    fs.rmSync(temporaryDirectory, {recursive: true});
  });

  it('should generate TLS key', async (): Promise<void> => {
    const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
    const nodeAlias: NodeAlias = 'node1';

    const tlsKey: NodeKeyObject = await keyManager.generateGrpcTlsKey(nodeAlias);
    expect(tlsKey.certificate.subject).not.to.equal('');
    expect(tlsKey.certificate.issuer).not.to.equal('');

    const files: PrivateKeyAndCertificateObject = await keyManager.storeTLSKey(nodeAlias, tlsKey, temporaryDirectory);
    expect(files.privateKeyFile).not.to.be.null;
    expect(files.certificateFile).not.to.be.null;

    const nodeKey: NodeKeyObject = await keyManager.loadTLSKey(nodeAlias, temporaryDirectory);
    expect(nodeKey.certificate.subject).to.deep.equal(tlsKey.certificate.subject);
    expect(nodeKey.certificate.issuer).to.deep.equal(tlsKey.certificate.issuer);
    expect(nodeKey.certificate.rawData.toString()).to.deep.equal(tlsKey.certificate.rawData.toString());
    expect(nodeKey.privateKey.algorithm).to.deep.equal(tlsKey.privateKey.algorithm);
    expect(nodeKey.privateKey.type).to.deep.equal(tlsKey.privateKey.type);

    expect(
      await tlsKey.certificate.verify({
        publicKey: tlsKey.certificate.publicKey,
        signatureOnly: true,
      }),
    ).to.be.true;

    fs.rmSync(temporaryDirectory, {recursive: true});
  }).timeout(Duration.ofSeconds(20).toMillis());

  it('should include an IP subjectAltName on the gRPC TLS certificate so SDK TLS clients pass hostname verification', async (): Promise<void> => {
    const nodeAlias: NodeAlias = 'node1';

    const tlsKey: NodeKeyObject = await keyManager.generateGrpcTlsKey(nodeAlias);

    // Without this SAN, grpc-java's hostname verification rejects the handshake with
    // "No subject alternative names present" (hiero-ledger/solo#6528).
    const subjectAltName: x509.SubjectAlternativeNameExtension | null = tlsKey.certificate.getExtension(
      x509.SubjectAlternativeNameExtension,
    );
    expect(subjectAltName).not.to.be.null;
    expect(subjectAltName?.names.toJSON()).to.deep.include({type: 'ip', value: KeyManager.TLS_CERTIFICATE_SAN_IP});
  }).timeout(Duration.ofSeconds(20).toMillis());

  it('should replace an existing certificate file when the key is stored again', async (): Promise<void> => {
    const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
    const nodeAlias: NodeAlias = 'node1' as NodeAlias;
    const signingKey: NodeKeyObject = await keyManager.generateSigningKey(nodeAlias);
    const nodeKeyFiles: PrivateKeyAndCertificateObject = keyManager.prepareNodeKeyFilePaths(
      nodeAlias,
      temporaryDirectory,
    );

    await keyManager.storeNodeKey(nodeAlias, signingKey, temporaryDirectory, nodeKeyFiles);
    const storedOnce: string = fs.readFileSync(nodeKeyFiles.certificateFile, 'utf8');
    await keyManager.storeNodeKey(nodeAlias, signingKey, temporaryDirectory, nodeKeyFiles);

    expect(fs.readFileSync(nodeKeyFiles.certificateFile, 'utf8')).to.equal(storedOnce);

    fs.rmSync(temporaryDirectory, {recursive: true});
  }).timeout(Duration.ofSeconds(20).toMillis());

  describe('getGrpcCertificateHash', (): void => {
    let certificatePem: string;
    let certificateDer: Buffer;

    before(async (): Promise<void> => {
      const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'grpc-cert-hash-'));
      const files: PrivateKeyAndCertificateObject = await keyManager.storeTLSKey(
        'node1',
        await keyManager.generateGrpcTlsKey('node1'),
        temporaryDirectory,
      );
      certificatePem = fs.readFileSync(files.certificateFile, 'utf8');
      certificateDer = Buffer.from(keyManager.getDerFromPem(certificatePem));
      fs.rmSync(temporaryDirectory, {recursive: true});
    });

    it('should hash the canonical PEM encoding of the certificate, not the DER bytes', (): void => {
      // OpenSSL writes the same canonical PEM the Java SDK re-encodes the presented certificate into
      const canonicalPem: string = new crypto.X509Certificate(certificateDer).toString();
      const expected: Buffer = crypto.createHash('sha384').update(canonicalPem, 'utf8').digest();

      const hash: Buffer = keyManager.getGrpcCertificateHash(certificatePem);

      expect(hash).to.have.lengthOf(48);
      expect(hash.equals(expected)).to.be.true;
      expect(hash.equals(crypto.createHash('sha384').update(certificateDer).digest())).to.be.false;
    });

    it('should not depend on the line endings or wrapping of the supplied PEM', (): void => {
      const base64: string = certificateDer.toString('base64');
      const rewrapped: string = [
        '-----BEGIN CERTIFICATE-----',
        ...(base64.match(/.{1,76}/g) ?? []),
        '-----END CERTIFICATE-----',
      ].join('\r\n');

      expect(keyManager.getGrpcCertificateHash(rewrapped).equals(keyManager.getGrpcCertificateHash(certificatePem))).to
        .be.true;
    });
  }).timeout(Duration.ofSeconds(20).toMillis());

  it('createTlsSecret should remove the generated cert and key from disk after storing them in the secret', async (): Promise<void> => {
    const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'tls-'));
    const domainName: string = 'explorer.example.com';
    const namespace: NamespaceName = NamespaceName.of('solo-e2e');
    const certificatePath: string = PathEx.join(temporaryDirectory, `${domainName}.crt`);
    const keyPath: string = PathEx.join(temporaryDirectory, `${domainName}.key`);

    const k8FactoryStub: K8Factory = {
      default: sinon.stub().returns({
        secrets: sinon.stub().returns({
          createOrReplace: sinon.stub().resolves(true),
        }),
      }),
    } as unknown as K8Factory;

    await KeyManager.createTlsSecret(k8FactoryStub, namespace, domainName, temporaryDirectory, 'ca-secret-test');

    // The cert/key must be uploaded to the secret and then removed from the cache, leaving no private key behind.
    expect(fs.existsSync(certificatePath)).to.be.false;
    expect(fs.existsSync(keyPath)).to.be.false;

    fs.rmSync(temporaryDirectory, {recursive: true});
  }).timeout(Duration.ofSeconds(20).toMillis());

  describe('loadNodeKey with corrupt or missing PEM files', (): void => {
    it('should report a typed error naming the private key file when the PEM is corrupt', async (): Promise<void> => {
      const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
      const nodeAlias: NodeAlias = 'node1';

      const signingKey: NodeKeyObject = await keyManager.generateSigningKey(nodeAlias);
      await keyManager.storeSigningKey(nodeAlias, signingKey, temporaryDirectory);

      const nodeKeyFiles: PrivateKeyAndCertificateObject = keyManager.prepareNodeKeyFilePaths(
        nodeAlias,
        temporaryDirectory,
      );
      fs.writeFileSync(nodeKeyFiles.privateKeyFile, '-----BEGIN PRIVATE KEY-----\ntruncated');

      try {
        await keyManager.loadSigningKey(nodeAlias, temporaryDirectory);
        expect.fail('expected loadSigningKey to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(NodeKeyLoadFailedSoloError);
        const soloError: NodeKeyLoadFailedSoloError = error as NodeKeyLoadFailedSoloError;
        expect(soloError.getFormattedCode()).to.equal('SOLO-3093');
        expect(soloError.message).to.include(nodeKeyFiles.privateKeyFile);
        expect(soloError.getTroubleshootingSteps()?.join('\n')).to.include('solo keys consensus generate');
      }

      fs.rmSync(temporaryDirectory, {recursive: true});
    }).timeout(Duration.ofSeconds(20).toMillis());

    it('should report a typed error naming the certificate file when the PEM is corrupt', async (): Promise<void> => {
      const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
      const nodeAlias: NodeAlias = 'node1';

      const signingKey: NodeKeyObject = await keyManager.generateSigningKey(nodeAlias);
      await keyManager.storeSigningKey(nodeAlias, signingKey, temporaryDirectory);

      const nodeKeyFiles: PrivateKeyAndCertificateObject = keyManager.prepareNodeKeyFilePaths(
        nodeAlias,
        temporaryDirectory,
      );
      fs.writeFileSync(nodeKeyFiles.certificateFile, 'not a pem certificate');

      try {
        await keyManager.loadSigningKey(nodeAlias, temporaryDirectory);
        expect.fail('expected loadSigningKey to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(NodeKeyLoadFailedSoloError);
        const soloError: NodeKeyLoadFailedSoloError = error as NodeKeyLoadFailedSoloError;
        expect(soloError.getFormattedCode()).to.equal('SOLO-3093');
        expect(soloError.message).to.include(nodeKeyFiles.certificateFile);
        expect(soloError.getTroubleshootingSteps()?.join('\n')).to.include('solo keys consensus generate');
      }

      fs.rmSync(temporaryDirectory, {recursive: true});
    }).timeout(Duration.ofSeconds(20).toMillis());

    it('should report a typed error naming the private key file when it is missing', async (): Promise<void> => {
      const temporaryDirectory: string = fs.mkdtempSync(PathEx.join(os.tmpdir(), 'keys-'));
      const nodeAlias: NodeAlias = 'node1';

      const nodeKeyFiles: PrivateKeyAndCertificateObject = keyManager.prepareNodeKeyFilePaths(
        nodeAlias,
        temporaryDirectory,
      );

      try {
        await keyManager.loadSigningKey(nodeAlias, temporaryDirectory);
        expect.fail('expected loadSigningKey to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(NodeKeyLoadFailedSoloError);
        const soloError: NodeKeyLoadFailedSoloError = error as NodeKeyLoadFailedSoloError;
        expect(soloError.getFormattedCode()).to.equal('SOLO-3093');
        expect(soloError.message).to.include(nodeKeyFiles.privateKeyFile);
      }

      fs.rmSync(temporaryDirectory, {recursive: true});
    });
  });
});
