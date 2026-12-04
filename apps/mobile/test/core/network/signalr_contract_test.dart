import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:signalr_netcore/signalr_client.dart';

void main() {
  final env = Platform.environment;
  test(
    'Connects to the API hub and receives a notification',
    () async {
      final received = Completer<String>();
      final connection = HubConnectionBuilder()
          .withUrl(
            env['TEST_HUB_URL']!,
            options: HttpConnectionOptions(
              accessTokenFactory: () async => env['TEST_HUB_TOKEN']!,
            ),
          )
          .withAutomaticReconnect()
          .build();

      connection.on('ReceiveNotification', (arguments) {
        final payload = arguments?.first as Map<String, dynamic>;
        if (!received.isCompleted)
          received.complete(payload['title'] as String);
      });
      try {
        await connection.start();
        await connection
            .invoke('JoinUserGroup', args: [env['TEST_HUB_SUBJECT']!]);
        // The Express test publishes after the group subscription is active.
        debugPrintSynchronously('HIREWISE_SIGNALR_READY');
        expect(
          await received.future.timeout(const Duration(seconds: 10)),
          'Flutter compatibility',
        );
      } finally {
        await connection.stop();
      }
    },
    skip: env['TEST_HUB_URL'] == null
        ? 'Run through the API contract suite'
        : false,
  );
}
