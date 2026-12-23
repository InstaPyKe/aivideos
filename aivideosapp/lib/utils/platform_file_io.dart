import 'dart:io';
import 'package:video_player/video_player.dart';

bool localFileExistsSync(String path) => File(path).existsSync();

VideoPlayerController createLocalFileVideoController(String path) {
  return VideoPlayerController.file(File(path));
}
