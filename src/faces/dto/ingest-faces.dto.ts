import {
  IsArray,
  IsString,
  IsNumber,
  IsOptional,
  ValidateBy,
  Min,
  ValidateNested,
  ArrayNotEmpty,
} from 'class-validator';
import { Type } from 'class-transformer';

/** 128 = old face-api engine, 512 = new ArcFace engine. */
const ENCODING_SIZES = [128, 512];

class FaceResultDto {
  @IsArray()
  @ValidateBy({
    name: 'encodingSize',
    validator: {
      validate: (v: unknown) =>
        Array.isArray(v) && ENCODING_SIZES.includes(v.length),
      defaultMessage: () => 'encoding must have 128 or 512 numbers',
    },
  })
  @IsNumber({}, { each: true })
  encoding: number[];

  @IsNumber()
  boxX: number;

  @IsNumber()
  boxY: number;

  @IsNumber()
  @Min(1)
  boxWidth: number;

  @IsNumber()
  @Min(1)
  boxHeight: number;

  @IsOptional()
  @IsString()
  personName?: string;
}

class PhotoResultDto {
  @IsString()
  photoId: string;

  // Empty means "scanned, no faces" — the photo still gets facesScannedAt.
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FaceResultDto)
  faces: FaceResultDto[];
}

export class IngestFacesDto {
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => PhotoResultDto)
  results: PhotoResultDto[];
}
